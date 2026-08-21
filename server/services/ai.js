const { queryAll, queryOne, run } = require('./d1');
const { generateDocument, buildImageFields } = require('./generator');
const { upload: r2Upload, presignedUrl } = require('./r2');
const { nextDocNumber } = require('./docNumber');
const { v4: uuidv4 } = require('uuid');

const PRIMARY_MODEL = process.env.GEMINI_PRIMARY_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.1-flash-lite';

async function callGemini(contents, tools = null, model = PRIMARY_MODEL) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured in environment variables');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
  
  const body = { contents };
  if (tools && tools.length > 0) {
    body.tools = [{ functionDeclarations: tools }];
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text();
    const status = res.status;
    if ((status === 429 || status === 503) && model === PRIMARY_MODEL) {
      console.warn(`[AI] Model ${PRIMARY_MODEL} returned ${status}. Falling back to ${FALLBACK_MODEL}...`);
      return callGemini(contents, tools, FALLBACK_MODEL);
    }
    throw new Error(`Gemini API Error (${status}): ${errText}`);
  }

  const data = await res.json();
  return data;
}

const toolDeclarations = [
  {
    name: 'list_templates',
    description: 'List all available document templates in DOCEASY with their IDs, names, categories, and field counts.',
    parameters: { type: 'OBJECT', properties: {}, required: [] }
  },
  {
    name: 'doc_attributes',
    description: 'Get detailed attribute and field explanations (field names, types, labels, requirements) for a specific template ID.',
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

    // Save document in D1
    await run(
      `INSERT INTO documents (id, doc_number, template_id, template_version, user_id, name, status)
       VALUES (?, ?, ?, ?, ?, ?, 'draft')`,
      [docId, docNumber, template_id, template.version, userId, name]
    );

    await run(
      `INSERT INTO document_data (id, document_id, data) VALUES (?, ?, ?)`,
      [uuidv4(), docId, JSON.stringify(fieldData)]
    );

    // Generate .docx and save to R2
    try {
      const imageFields = await buildImageFields(template_id, docId);
      const buffer = await generateDocument(template.r2_key, fieldData, imageFields);
      const r2Key = `generated/${docId}.docx`;
      await r2Upload(r2Key, buffer, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

      const downloadUrl = await presignedUrl(r2Key, 86400); // 24 hours

      return {
        success: true,
        document_id: docId,
        doc_number: docNumber,
        name,
        template_name: template.name,
        download_url: downloadUrl,
        view_url: `/doc.html?id=${docId}`,
        message: `Document ${docNumber} successfully created and generated!`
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

async function processAiChat(conversationId, userPrompt, userId) {
  // 1. Save user message to D1
  const userMsgId = uuidv4();
  await run(
    'INSERT INTO ai_messages (id, conversation_id, role, content) VALUES (?, ?, ?, ?)',
    [userMsgId, conversationId, 'user', userPrompt]
  );

  // 2. Fetch all messages for conversation history
  const dbMessages = await queryAll(
    'SELECT role, content, tool_calls, tool_results FROM ai_messages WHERE conversation_id = ? ORDER BY created_at ASC',
    [conversationId]
  );

  // 3. Construct Gemini contents format
  const contents = [];
  for (const m of dbMessages) {
    const role = m.role === 'user' ? 'user' : 'model';
    const parts = [];
    if (m.content) parts.push({ text: m.content });
    if (m.tool_calls) {
      try {
        const calls = JSON.parse(m.tool_calls);
        for (const call of calls) {
          parts.push({ functionCall: { name: call.name, args: call.args } });
        }
      } catch {}
    }
    if (m.role === 'tool' && m.tool_results) {
      try {
        const res = JSON.parse(m.tool_results);
        parts.push({ functionResponse: { name: res.name, response: res.result } });
      } catch {}
    }
    if (parts.length > 0) {
      contents.push({ role, parts });
    }
  }

  const systemInstruction = {
    role: 'user',
    parts: [{ text: `You are DocEase AI, an expert document automation assistant for Abikaz. You help users find templates, inspect fields, and create documents effortlessly using your available tools. When a user asks to create a document, use list_templates to find the right template, doc_attributes if needed to check fields, and then create_document to generate the document and provide the inline download link.` }]
  };

  const fullContents = [systemInstruction, { role: 'model', parts: [{ text: 'Understood. I am DocEase AI, ready to assist with document creation and automation.' }] }, ...contents];

  // 4. Gemini completion loop (handling tool calls)
  let responseData = await callGemini(fullContents, toolDeclarations);
  let candidate = responseData.candidates?.[0];
  let contentParts = candidate?.content?.parts || [];

  let assistantText = '';
  let toolCallsList = [];
  let toolResultsList = [];

  for (const part of contentParts) {
    if (part.text) assistantText += part.text;
    if (part.functionCall) {
      toolCallsList.push(part.functionCall);
    }
  }

  if (toolCallsList.length > 0) {
    const asstMsgId = uuidv4();
    await run(
      'INSERT INTO ai_messages (id, conversation_id, role, content, tool_calls) VALUES (?, ?, ?, ?, ?)',
      [asstMsgId, conversationId, 'assistant', assistantText || null, JSON.stringify(toolCallsList)]
    );

    for (const call of toolCallsList) {
      const toolResult = await executeTool(call.name, call.args, userId);
      toolResultsList.push({ name: call.name, result: toolResult });

      const toolMsgId = uuidv4();
      await run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, tool_results) VALUES (?, ?, ?, ?, ?)',
        [toolMsgId, conversationId, 'tool', JSON.stringify(toolResult), JSON.stringify({ name: call.name, result: toolResult })]
      );
    }

    fullContents.push({ role: 'model', parts: contentParts });
    const toolResponseParts = toolResultsList.map(tr => ({
      functionResponse: { name: tr.name, response: tr.result }
    }));
    fullContents.push({ role: 'user', parts: toolResponseParts });

    const secondResponseData = await callGemini(fullContents, toolDeclarations);
    const secondCandidate = secondResponseData.candidates?.[0];
    const secondParts = secondCandidate?.content?.parts || [];

    let finalAnswer = '';
    for (const part of secondParts) {
      if (part.text) finalAnswer += part.text;
    }

    const finalMsgId = uuidv4();
    await run(
      'INSERT INTO ai_messages (id, conversation_id, role, content) VALUES (?, ?, ?, ?)',
      [finalMsgId, conversationId, 'assistant', finalAnswer || 'Document generated successfully!']
    );

    await run("UPDATE ai_conversations SET updated_at = datetime('now') WHERE id = ?", [conversationId]);

    return {
      reply: finalAnswer || 'Document generated successfully!',
      tool_calls: toolCallsList,
      tool_results: toolResultsList
    };
  } else {
    const asstMsgId = uuidv4();
    await run(
      'INSERT INTO ai_messages (id, conversation_id, role, content) VALUES (?, ?, ?, ?)',
      [asstMsgId, conversationId, 'assistant', assistantText]
    );

    await run("UPDATE ai_conversations SET updated_at = datetime('now') WHERE id = ?", [conversationId]);

    return {
      reply: assistantText,
      tool_calls: [],
      tool_results: []
    };
  }
}

module.exports = { processAiChat };
