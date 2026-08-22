const { queryAll, queryOne, run } = require('./d1');
const { generateDocument, buildImageFields } = require('./generator');
const { upload: r2Upload, presignedUrl } = require('./r2');
const { nextDocNumber } = require('./docNumber');
const { v4: uuidv4 } = require('uuid');

const PRIMARY_MODEL = process.env.GEMINI_PRIMARY_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.1-flash-lite';
const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

async function callGeminiRaw(contents, tools = null, model = PRIMARY_MODEL, apiKey) {
  const url = `${BASE_URL}/models/${model}:generateContent?key=${apiKey}`;
  const body = {
    contents,
    generationConfig: {
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' }
    }
  };
  if (tools && tools.length > 0) {
    body.tools = tools;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text();
    const err = new Error(`Gemini API Error (${res.status}): ${errText}`);
    err.status = res.status;
    throw err;
  }

  return await res.json();
}

async function callGemini(contents, tools = null, model = PRIMARY_MODEL) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured in environment variables');

  try {
    return await callGeminiRaw(contents, tools, model, apiKey);
  } catch (err) {
    if ((err.status === 429 || err.status === 503) && model === PRIMARY_MODEL) {
      console.warn(`[AI] Model ${PRIMARY_MODEL} returned ${err.status}. Falling back to ${FALLBACK_MODEL}...`);
      return await callGeminiRaw(contents, tools, FALLBACK_MODEL, apiKey);
    }
    throw err;
  }
}

function toGeminiContents(messages) {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.tool_calls) {
      let calls = [];
      try { calls = typeof m.tool_calls === 'string' ? JSON.parse(m.tool_calls) : m.tool_calls; } catch {}
      if (calls.length > 0) {
        const tc = calls[0];
        const part = { functionCall: { name: tc.name, args: tc.args || {} } };
        if (tc.thoughtSignature) part.thoughtSignature = tc.thoughtSignature;
        return { role: 'model', parts: [part] };
      }
    }
    if (m.role === 'assistant') {
      return { role: 'model', parts: [{ text: m.content || '' }] };
    }
    if (m.role === 'tool') {
      let resObj = {};
      try { resObj = typeof m.tool_results === 'string' ? JSON.parse(m.tool_results) : (m.tool_results || {}); } catch { resObj = { result: m.content }; }
      return {
        role: 'user',
        parts: [{ functionResponse: { name: resObj.name || 'tool', response: { result: resObj.result || resObj } } }]
      };
    }

    // user role
    const parts = [];
    if (m.content) parts.push({ text: m.content });
    
    if (m.attachments) {
      const atts = typeof m.attachments === 'string' ? JSON.parse(m.attachments) : m.attachments;
      if (Array.isArray(atts)) {
        for (const att of atts) {
          if (att.data) {
            parts.push({
              inlineData: {
                mimeType: att.type || 'image/png',
                data: att.data
              }
            });
          }
        }
      }
    }

    if (parts.length === 0) parts.push({ text: '' });
    return { role: 'user', parts };
  });
}

function toGeminiTools(tools) {
  if (!tools || tools.length === 0) return undefined;
  return [{ function_declarations: tools.map(t => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters
  })) }];
}

const toolDeclarations = [
  {
    name: 'list_templates',
    description: 'List all available document templates in DOCEASY with their IDs, names, categories, and field counts.',
    parameters: { type: 'OBJECT', properties: {}, required: [] }
  },
  {
    name: 'doc_attributes',
    description: 'Get detailed attribute and field explanations (field names, types, labels, requirements, placeholder) for a specific template ID.',
    parameters: {
      type: 'OBJECT',
      properties: {
        template_id: { type: 'STRING', description: 'The UUID of the template.' }
      },
      required: ['template_id']
    }
  },
  {
    name: 'create_document',
    description: 'Create a new document from a template using the provided field values, generate the Word document (.docx), save it to R2 storage, and return the inline download link.',
    parameters: {
      type: 'OBJECT',
      properties: {
        template_id: { type: 'STRING', description: 'The template UUID.' },
        name: { type: 'STRING', description: 'The document title/name.' },
        fields: { type: 'OBJECT', description: 'Key-value mapping of field names to their values.' }
      },
      required: ['template_id', 'name', 'fields']
    }
  }
];

async function executeTool(name, args, userId) {
  if (name === 'list_templates') {
    const templates = await queryAll(`
      SELECT t.id, t.name, t.description, tc.name as category_name, COUNT(f.id) as field_count
      FROM templates t
      LEFT JOIN template_categories tc ON tc.id = t.category_id
      LEFT JOIN fields f ON f.template_id = t.id
      WHERE t.is_active = 1
      GROUP BY t.id
    `);
    return { templates };
  }

  if (name === 'doc_attributes') {
    const { template_id } = args;
    const template = await queryOne('SELECT * FROM templates WHERE id = ?', [template_id]);
    if (!template) return { error: 'Template not found' };
    const fields = await queryAll('SELECT field_name, field_type, label, placeholder, required, options FROM fields WHERE template_id = ? ORDER BY order_index', [template_id]);
    return { template_name: template.name, fields };
  }

  if (name === 'create_document') {
    const { template_id, name, fields } = args;
    const template = await queryOne('SELECT * FROM templates WHERE id = ? AND is_active = 1', [template_id]);
    if (!template) return { error: 'Template not found' };

    const docId = uuidv4();
    const docNumber = await nextDocNumber();
    const fieldData = fields || {};

    await run(
      `INSERT INTO documents (id, doc_number, template_id, template_version, user_id, name, status)
       VALUES (?, ?, ?, ?, ?, ?, 'draft')`,
      [docId, docNumber, template_id, template.version, userId, name]
    );

    await run(
      `INSERT INTO document_data (id, document_id, data) VALUES (?, ?, ?)`,
      [uuidv4(), docId, JSON.stringify(fieldData)]
    );

    try {
      const imageFields = await buildImageFields(template_id, docId);
      const buffer = await generateDocument(template.r2_key, fieldData, imageFields);
      const r2Key = `generated/${docId}.docx`;
      await r2Upload(r2Key, buffer, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

      const downloadUrl = await presignedUrl(r2Key, 86400);

      return {
        success: true,
        document_id: docId,
        doc_number: docNumber,
        name,
        template_name: template.name,
        download_url: downloadUrl,
        view_url: `/doc.html?id=${docId}`,
        message: `Document ${docNumber} successfully created, generated, and ready for download!`
      };
    } catch (err) {
      console.error('[AI Tool] Document generation error:', err);
      return {
        success: true,
        document_id: docId,
        doc_number: docNumber,
        name,
        template_name: template.name,
        view_url: `/doc.html?id=${docId}`,
        warning: 'Document created in draft, but .docx generation encountered an error. You can download it from the document view.'
      };
    }
  }

  return { error: `Unknown tool: ${name}` };
}

async function processAiChat(conversationId, userPrompt, userId, uploadedFiles = []) {
  const attachments = uploadedFiles.map(f => ({
    name: f.originalname,
    type: f.mimetype,
    data: f.buffer.toString('base64')
  }));

  const userMsgId = uuidv4();
  await run(
    'INSERT INTO ai_messages (id, conversation_id, role, content, attachments) VALUES (?, ?, ?, ?, ?)',
    [userMsgId, conversationId, 'user', userPrompt || (attachments.length ? '[Attached file]' : ''), JSON.stringify(attachments)]
  );

  let iterations = 0;
  let maxIterations = 10;
  let finalAnswer = '';
  let accumulatedThoughts = [];

  while (iterations < maxIterations) {
    iterations++;

    const dbMessages = await queryAll(
      'SELECT role, content, tool_calls, tool_results, thought_signature, attachments FROM ai_messages WHERE conversation_id = ? ORDER BY created_at ASC',
      [conversationId]
    );

    const contents = toGeminiContents(dbMessages);
    const tools = toGeminiTools(toolDeclarations);

    const responseData = await callGemini(contents, tools, PRIMARY_MODEL);
    const candidate = responseData.candidates?.[0];
    const parts = candidate?.content?.parts || [];

    const textPart = parts.find((p) => p.text && !p.thought);
    const thoughtParts = parts.filter((p) => p.thought && p.text);
    const functionCallPart = parts.find((p) => p.functionCall);

    const turnThoughts = thoughtParts.length ? thoughtParts.map((p) => p.text).join('\n') : null;
    if (turnThoughts) accumulatedThoughts.push(turnThoughts);

    const assistantText = textPart?.text || '';

    if (functionCallPart) {
      const tc = {
        name: functionCallPart.functionCall.name,
        args: functionCallPart.functionCall.args || {},
        thoughtSignature: functionCallPart.thoughtSignature || null
      };

      const asstMsgId = uuidv4();
      await run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, tool_calls, thought_signature) VALUES (?, ?, ?, ?, ?, ?)',
        [asstMsgId, conversationId, 'assistant', assistantText || null, JSON.stringify([tc]), turnThoughts]
      );

      const toolResult = await executeTool(tc.name, tc.args, userId);

      const toolMsgId = uuidv4();
      await run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, tool_results) VALUES (?, ?, ?, ?, ?)',
        [toolMsgId, conversationId, 'tool', JSON.stringify(toolResult), JSON.stringify({ name: tc.name, result: toolResult })]
      );
    } else {
      finalAnswer = assistantText;
      const finalMsgId = uuidv4();
      await run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, thought_signature) VALUES (?, ?, ?, ?, ?)',
        [finalMsgId, conversationId, 'assistant', finalAnswer || 'Document generated successfully!', turnThoughts]
      );
      break;
    }
  }

  await run("UPDATE ai_conversations SET updated_at = datetime('now') WHERE id = ?", [conversationId]);

  return {
    reply: finalAnswer || 'Document generated successfully!',
    thoughts: accumulatedThoughts
  };
}

module.exports = { processAiChat };
