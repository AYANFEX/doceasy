const { queryAll, queryOne, run } = require('./d1');
const { generateDocument, buildImageFields } = require('./generator');
const { upload: r2Upload, download: r2Download, presignedUrl, imageKey, exists: r2Exists } = require('./r2');
const { nextDocNumber } = require('./docNumber');
const { log, Actions } = require('./activity');
const { v4: uuidv4 } = require('uuid');

const PRIMARY_MODEL = process.env.GEMINI_PRIMARY_MODEL || 'gemini-3.5-flash-lite';
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.1-flash-lite';
const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

const MAX_TOOL_ROUNDS = 25;
const MAX_IDENTICAL_FAILURES = 2;

function sendEvent(res, event, data) {
  if (res && typeof res.write === 'function' && !res.writableEnded) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}

function toolCallSignature(toolCall) {
  return `${toolCall.name}:${JSON.stringify(toolCall.args || {})}`;
}

const SYSTEM_INSTRUCTION = `You are DocEase AI, the official document automation assistant for DOCEASY (Abikaz).

Key Guidelines & Mandatory Operating Rules:
1. FIELD FORMATTING (CAPITAL LETTERS): When creating a document or filling template fields using the create_document tool, ALWAYS format all text field values in CAPITAL LETTERS (UPPERCASE) (e.g. "JOHN DOE", "14 BROAD STREET", "LAGOS STATE", "ADMINISTRATIVE OFFICER").
2. NEVER GUESS REQUIRED FIELDS: NEVER guess, fabricate, or hallucinate field values—especially for required fields, personal identifiers, addresses, dates, or financial figures. If any required information is missing or ambiguous, ask the user explicitly to provide it before attempting to generate the document.
3. IMAGE / ATTACHMENT REQUIREMENTS: If a template requires an image field (e.g. passport photograph, signature, badge, logo, or stamp) and the user has NOT uploaded or provided an image/photo, DO NOT make up fake or placeholder image URLs. Instead, list the required image fields and explicitly prompt the user to attach or upload their photo/image before generating the document. Once the user provides the photo or image attachment, proceed with creating the document.
4. POST-CREATION VERIFICATION & ERROR CORRECTION: Always cross-check and verify what was created immediately after the create_document tool succeeds. Summarize the generated document details (Document Title, Document Number, Template Name, and key filled field values) to the user and confirm that all requested attributes and images were accurately populated. If you notice ANY mistake, discrepancy, or omitted detail, NEVER hesitate to point it out immediately and re-generate the document correctly—do not overlook or gloss over errors, as inaccurate documents can have serious real-world costs for the user.
5. TONE & PROFESSIONALISM: Be helpful, concise, highly accurate, and professional.`;

async function callGeminiRaw(contents, tools = null, model = PRIMARY_MODEL, apiKey) {
  const url = `${BASE_URL}/models/${model}:generateContent?key=${apiKey}`;
  const body = {
    systemInstruction: {
      parts: [{ text: SYSTEM_INSTRUCTION }]
    },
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
    if ((err.status === 404 || err.status === 429 || err.status === 503) && model === PRIMARY_MODEL) {
      console.warn(`[AI] Model ${PRIMARY_MODEL} returned ${err.status}. Falling back to ${FALLBACK_MODEL}...`);
      return await callGeminiRaw(contents, tools, FALLBACK_MODEL, apiKey);
    }
    throw err;
  }
}

function isBase64Token(str) {
  if (!str || typeof str !== 'string') return false;
  const trimmed = str.trim();
  return trimmed.length > 40 && !trimmed.includes(' ') && /^[A-Za-z0-9+/=]+$/.test(trimmed);
}

function toGeminiContents(messages) {
  const contents = [];
  for (const m of messages) {
    if (m.role === 'assistant') {
      const parts = [];
      let toolCalls = [];
      try {
        toolCalls = typeof m.tool_calls === 'string' ? JSON.parse(m.tool_calls || '[]') : (m.tool_calls || []);
      } catch {}
      if (Array.isArray(toolCalls) && toolCalls.length > 0) {
        for (const tc of toolCalls) {
          if (tc && tc.name) {
            const part = { functionCall: { name: tc.name, args: tc.args || {} } };
            const sig = tc.thoughtSignature || tc.thought_signature || (isBase64Token(m.thought_signature) ? m.thought_signature : null);
            if (sig) {
              part.thoughtSignature = sig;
            }
            parts.push(part);
          }
        }
      }
      if (m.content) {
        parts.push({ text: m.content });
      }
      if (parts.length === 0) {
        parts.push({ text: '' });
      }
      contents.push({ role: 'model', parts });
    } else if (m.role === 'tool') {
      let resObj = {};
      try {
        resObj = typeof m.tool_results === 'string' ? JSON.parse(m.tool_results) : (m.tool_results || {});
      } catch {
        resObj = { result: m.content };
      }
      const toolName = resObj.name || 'tool';
      let payload = resObj.result !== undefined ? resObj.result : resObj;
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch {}
      }
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: toolName,
            response: { name: toolName, content: payload }
          }
        }]
      });
    } else {
      // user role
      const parts = [];
      if (m.content) parts.push({ text: m.content });
      if (m.attachments) {
        let atts = [];
        try {
          atts = typeof m.attachments === 'string' ? JSON.parse(m.attachments) : m.attachments;
        } catch {}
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
      contents.push({ role: 'user', parts });
    }
  }
  return contents;
}

function toGeminiTools(tools) {
  if (!tools || tools.length === 0) return undefined;
  return [{
    function_declarations: tools.map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters
    }))
  }];
}

const toolDeclarations = [
  {
    name: 'list_templates',
    description: 'List all available document templates in DOCEASY with their IDs, names, descriptions, categories, and field counts.',
    parameters: { type: 'OBJECT', properties: {}, required: [] }
  },
  {
    name: 'doc_attributes',
    description: 'Get detailed attribute and field definitions (field names, types, labels, requirements, placeholders, options) for a specific template ID.',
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
    description: 'Create and generate a new document from a template using provided field values, compile the Word document (.docx), save it to storage, and return the download link and editor view URL.',
    parameters: {
      type: 'OBJECT',
      properties: {
        template_id: { type: 'STRING', description: 'The template UUID.' },
        name: { type: 'STRING', description: 'The title/name of the new document.' },
        fields: { type: 'OBJECT', description: 'Key-value mapping of field names to their respective values.' }
      },
      required: ['template_id', 'name', 'fields']
    }
  },
  {
    name: 'get_document_info',
    description: 'Get metadata and field data of an existing generated document by its document ID.',
    parameters: {
      type: 'OBJECT',
      properties: {
        document_id: { type: 'STRING', description: 'The UUID of the document.' }
      },
      required: ['document_id']
    }
  },
  {
    name: 'list_recent_documents',
    description: 'List recent documents created by the current user.',
    parameters: {
      type: 'OBJECT',
      properties: {
        limit: { type: 'INTEGER', description: 'Maximum number of documents to return (default 10).' }
      },
      required: []
    }
  }
];

async function executeTool(name, args, userId, conversationId = null) {
  if (name === 'list_templates') {
    const templates = await queryAll(`
      SELECT t.id, t.name, t.description, tc.name as category_name, COUNT(f.id) as field_count
      FROM templates t
      LEFT JOIN template_categories tc ON tc.id = t.category_id
      LEFT JOIN fields f ON f.template_id = t.id
      WHERE t.is_active = 1
      GROUP BY t.id
      ORDER BY t.name ASC
    `);
    return { ok: true, content: JSON.stringify({ count: templates.length, templates }, null, 2), result: { templates } };
  }

  if (name === 'doc_attributes') {
    const { template_id } = args;
    const template = await queryOne('SELECT * FROM templates WHERE id = ? AND is_active = 1', [template_id]);
    if (!template) {
      return { ok: false, content: 'Template not found', result: { error: 'Template not found' } };
    }
    const fields = await queryAll('SELECT field_name, field_type, label, placeholder, required, options FROM fields WHERE template_id = ? ORDER BY order_index ASC', [template_id]);
    const formattedFields = fields.map(f => {
      let options = f.options;
      try { if (options && typeof options === 'string') options = JSON.parse(options); } catch {}
      return { ...f, options };
    });
    return {
      ok: true,
      content: JSON.stringify({ template_id, template_name: template.name, fields: formattedFields }, null, 2),
      result: { template_name: template.name, fields: formattedFields }
    };
  }

  if (name === 'create_document') {
    const { template_id, name: docName, fields } = args;
    const template = await queryOne('SELECT * FROM templates WHERE id = ? AND is_active = 1', [template_id]);
    if (!template) {
      return { ok: false, content: 'Template not found or inactive', result: { error: 'Template not found' } };
    }

    const docId = uuidv4();
    const docNumber = await nextDocNumber();
    let fieldData = fields || {};
    if (typeof fieldData === 'string') {
      try { fieldData = JSON.parse(fieldData); } catch {}
    }

    await run(
      `INSERT INTO documents (id, doc_number, template_id, template_version, user_id, name, status)
       VALUES (?, ?, ?, ?, ?, ?, 'draft')`,
      [docId, docNumber, template_id, template.version, userId, docName || `${template.name} Document`]
    );

    await run(
      `INSERT INTO document_data (id, document_id, data) VALUES (?, ?, ?)`,
      [uuidv4(), docId, JSON.stringify(fieldData)]
    );

    // Process image fields for this template
    const templateImageFields = await queryAll(
      `SELECT * FROM fields WHERE template_id = ? AND field_type = 'image'`,
      [template_id]
    );

    const insertedImageFields = new Set();

    for (const imgFieldDef of templateImageFields) {
      const fieldVal = fieldData[imgFieldDef.field_name] ||
                       fieldData[imgFieldDef.field_name.toLowerCase()] ||
                       fieldData[imgFieldDef.label];

      if (fieldVal && typeof fieldVal === 'string') {
        const trimmedVal = fieldVal.trim();
        let imageBuffer = null;
        let mimeType = 'image/jpeg';
        let ext = 'jpg';

        // 1. Base64 data URI
        if (trimmedVal.startsWith('data:image/')) {
          try {
            const mimeMatch = trimmedVal.match(/^data:(image\/\w+);base64,/);
            mimeType = mimeMatch ? mimeMatch[1] : 'image/jpeg';
            ext = mimeType.includes('png') ? 'png' : 'jpg';
            const base64Data = trimmedVal.replace(/^data:image\/\w+;base64,/, '');
            imageBuffer = Buffer.from(base64Data, 'base64');
          } catch (err) {
            console.error(`[AI Tool] Error decoding base64 image for ${imgFieldDef.field_name}:`, err);
          }
        }
        // 2. R2 URL (Cloudflare R2 private or presigned URL or direct key)
        else if (trimmedVal.includes('.r2.cloudflarestorage.com') || trimmedVal.includes('.r2.dev')) {
          try {
            const urlObj = new URL(trimmedVal);
            let r2Key = urlObj.pathname.replace(/^\//, '');
            const bucketName = process.env.CF_R2_BUCKET_NAME || 'doceasy';
            if (r2Key.startsWith(`${bucketName}/`)) {
              r2Key = r2Key.substring(bucketName.length + 1);
            }

            // Try direct S3 download from R2
            try {
              imageBuffer = await r2Download(r2Key);
              ext = r2Key.split('.').pop().toLowerCase() || 'jpg';
              mimeType = ext === 'png' ? 'image/png' : 'image/jpeg';
            } catch (s3Err) {
              // If S3 direct download fails, attempt HTTP fetch (in case presigned)
              const fetchRes = await fetch(trimmedVal);
              if (fetchRes.ok) {
                const ab = await fetchRes.arrayBuffer();
                imageBuffer = Buffer.from(ab);
                mimeType = fetchRes.headers.get('content-type') || 'image/jpeg';
                ext = mimeType.includes('png') ? 'png' : 'jpg';
              }
            }
          } catch (err) {
            console.error(`[AI Tool] Error processing R2 URL for ${imgFieldDef.field_name}:`, err);
          }
        }
        // 3. Raw R2 key (e.g. "uploads/...", "images/...")
        else if (!trimmedVal.startsWith('http://') && !trimmedVal.startsWith('https://')) {
          try {
            imageBuffer = await r2Download(trimmedVal);
            ext = trimmedVal.split('.').pop().toLowerCase() || 'jpg';
            mimeType = ext === 'png' ? 'image/png' : 'image/jpeg';
          } catch (err) {
            console.error(`[AI Tool] Error downloading raw R2 key for ${imgFieldDef.field_name}:`, err);
          }
        }
        // 4. External HTTP/HTTPS image URL
        else if (trimmedVal.startsWith('http://') || trimmedVal.startsWith('https://')) {
          try {
            const imgRes = await fetch(trimmedVal);
            if (imgRes.ok) {
              const ab = await imgRes.arrayBuffer();
              imageBuffer = Buffer.from(ab);
              mimeType = imgRes.headers.get('content-type') || 'image/jpeg';
              ext = mimeType.includes('png') ? 'png' : 'jpg';
            }
          } catch (err) {
            console.error(`[AI Tool] Error fetching external image for ${imgFieldDef.field_name}:`, err);
          }
        }

        // Save normalized image to R2 under this document's key
        if (imageBuffer && imageBuffer.length > 0) {
          try {
            const key = imageKey(docId, imgFieldDef.field_name, ext);
            await r2Upload(key, imageBuffer, mimeType);
            await run(
              `INSERT INTO document_images (id, document_id, field_name, r2_key) VALUES (?, ?, ?, ?)`,
              [uuidv4(), docId, imgFieldDef.field_name, key]
            );
            insertedImageFields.add(imgFieldDef.field_name);
          } catch (err) {
            console.error(`[AI Tool] Error saving normalized image for ${imgFieldDef.field_name}:`, err);
          }
        }
      }
    }

    // If any image fields are still missing, check conversation attachments
    if (conversationId && templateImageFields.some(f => !insertedImageFields.has(f.field_name))) {
      try {
        const recentMsgs = await queryAll(
          `SELECT attachments FROM ai_messages WHERE conversation_id = ? AND attachments IS NOT NULL ORDER BY created_at DESC LIMIT 5`,
          [conversationId]
        );
        for (const m of recentMsgs) {
          let atts = [];
          try { atts = typeof m.attachments === 'string' ? JSON.parse(m.attachments) : (m.attachments || []); } catch {}
          for (const att of atts) {
            if (att && att.data && att.type && att.type.startsWith('image/')) {
              for (const imgFieldDef of templateImageFields) {
                if (!insertedImageFields.has(imgFieldDef.field_name)) {
                  const ext = att.type.includes('png') ? 'png' : 'jpg';
                  const buffer = Buffer.from(att.data, 'base64');
                  const key = imageKey(docId, imgFieldDef.field_name, ext);
                  await r2Upload(key, buffer, att.type);
                  await run(
                    `INSERT INTO document_images (id, document_id, field_name, r2_key) VALUES (?, ?, ?, ?)`,
                    [uuidv4(), docId, imgFieldDef.field_name, key]
                  );
                  insertedImageFields.add(imgFieldDef.field_name);
                  break;
                }
              }
            }
          }
        }
      } catch (err) {
        console.error('[AI Tool] Error finding conversation attachments for images:', err);
      }
    }

    try {
      const imageFields = await buildImageFields(template_id, docId);
      const buffer = await generateDocument(template.r2_key, fieldData, imageFields);
      const r2Key = `generated/${docId}.docx`;
      await r2Upload(r2Key, buffer, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

      const downloadUrl = await presignedUrl(r2Key, 86400);

      await log(userId, Actions.DOCUMENT_CREATED, 'document', docId, {
        template_id,
        name: docName,
        doc_number: docNumber,
        source: 'ai_assistant'
      });

      const resObj = {
        success: true,
        document_id: docId,
        doc_number: docNumber,
        name: docName,
        template_name: template.name,
        download_url: downloadUrl,
        view_url: `/doc.html?id=${docId}`,
        message: `Document ${docNumber} successfully created, generated, and ready for download!`
      };

      return {
        ok: true,
        content: JSON.stringify(resObj, null, 2),
        result: resObj
      };
    } catch (err) {
      console.error('[AI Tool] Document generation error:', err);
      const resObj = {
        success: true,
        document_id: docId,
        doc_number: docNumber,
        name: docName,
        template_name: template.name,
        view_url: `/doc.html?id=${docId}`,
        warning: 'Document created in draft, but .docx generation encountered an error. You can download or edit it from the document view.'
      };
      return {
        ok: true,
        content: JSON.stringify(resObj, null, 2),
        result: resObj
      };
    }
  }

  if (name === 'get_document_info') {
    const { document_id } = args;
    const doc = await queryOne(
      `SELECT d.*, t.name as template_name
       FROM documents d
       JOIN templates t ON t.id = d.template_id
       WHERE d.id = ? AND d.user_id = ?`,
      [document_id, userId]
    );
    if (!doc) return { ok: false, content: 'Document not found', result: { error: 'Document not found' } };
    const docData = await queryOne('SELECT data FROM document_data WHERE document_id = ?', [document_id]);
    const dataObj = docData ? JSON.parse(docData.data) : {};
    return {
      ok: true,
      content: JSON.stringify({ ...doc, data: dataObj }, null, 2),
      result: { ...doc, data: dataObj, view_url: `/doc.html?id=${document_id}` }
    };
  }

  if (name === 'list_recent_documents') {
    const limit = Math.min(parseInt(args.limit, 10) || 10, 20);
    const docs = await queryAll(
      `SELECT d.id, d.doc_number, d.name, d.status, d.created_at, d.updated_at, t.name as template_name
       FROM documents d
       JOIN templates t ON t.id = d.template_id
       WHERE d.user_id = ?
       ORDER BY d.updated_at DESC
       LIMIT ?`,
      [userId, limit]
    );
    return {
      ok: true,
      content: JSON.stringify({ count: docs.length, documents: docs }, null, 2),
      result: { documents: docs }
    };
  }

  return { ok: false, content: `Unknown tool: ${name}`, result: { error: `Unknown tool: ${name}` } };
}

async function processAiChatStream(conversationId, userPrompt, userId, uploadedFiles = [], res = null, options = {}) {
  const { maxRounds = MAX_TOOL_ROUNDS, enabledTools = null } = options;

  const attachments = (uploadedFiles || []).map(f => ({
    name: f.originalname || f.name,
    type: f.mimetype || f.type || 'application/octet-stream',
    size: f.size || (f.buffer ? f.buffer.length : 0),
    data: f.buffer ? f.buffer.toString('base64') : (f.data || '')
  }));

  if (userPrompt || attachments.length) {
    const userMsgId = uuidv4();
    await run(
      'INSERT INTO ai_messages (id, conversation_id, role, content, attachments) VALUES (?, ?, ?, ?, ?)',
      [userMsgId, conversationId, 'user', userPrompt || '', JSON.stringify(attachments)]
    );
  }

  let toolsToDeclare = toolDeclarations;
  if (enabledTools && Array.isArray(enabledTools)) {
    toolsToDeclare = toolDeclarations.filter(t => enabledTools.includes(t.name));
  }

  const failureCounts = new Map();
  let round = 0;
  let limitReached = false;
  let finalAnswer = '';
  let accumulatedThoughts = [];

  while (round < maxRounds) {
    round++;

    sendEvent(res, 'status', { message: 'Thinking & analyzing...' });

    const dbMessages = await queryAll(
      'SELECT role, content, tool_calls, tool_results, thought_signature, attachments FROM ai_messages WHERE conversation_id = ? ORDER BY created_at ASC',
      [conversationId]
    );

    // Apply memory truncation for large conversations:
    // Truncate assistant messages older than 20 turns, user older than 25
    let asstCount = 0;
    let userCount = 0;
    for (let i = dbMessages.length - 1; i >= 0; i--) {
      const msg = dbMessages[i];
      if (msg.role === 'assistant') {
        asstCount++;
        if (asstCount > 20) msg.content = '_truncated_';
      } else if (msg.role === 'user') {
        userCount++;
        if (userCount > 25) {
          msg.content = '_truncated_';
          msg.attachments = '[]';
        }
      }
    }

    const contents = toGeminiContents(dbMessages);
    const tools = toGeminiTools(toolsToDeclare);

    let responseData;
    try {
      responseData = await callGemini(contents, tools, PRIMARY_MODEL);
    } catch (err) {
      console.error('[AI] Call error:', err);
      sendEvent(res, 'error', { message: err.message || 'AI request failed' });
      throw err;
    }

    const candidate = responseData.candidates?.[0];
    const parts = candidate?.content?.parts || [];

    const textParts = parts.filter((p) => p.text && !p.thought);
    const thoughtParts = parts.filter((p) => p.thought && p.text);
    const functionCallPart = parts.find((p) => p.functionCall);

    const turnThoughts = thoughtParts.length ? thoughtParts.map((p) => p.text).join('\n') : null;
    if (turnThoughts) {
      accumulatedThoughts.push(turnThoughts);
      sendEvent(res, 'thought', { text: turnThoughts });
    }

    const assistantText = textParts.map(p => p.text).join('\n') || '';

    if (functionCallPart) {
      const thoughtSig = functionCallPart.thoughtSignature || functionCallPart.thought_signature || candidate?.thoughtSignature || null;
      const tc = {
        id: `call_${uuidv4().substring(0, 8)}`,
        name: functionCallPart.functionCall.name,
        args: functionCallPart.functionCall.args || {},
        thoughtSignature: thoughtSig
      };

      const asstMsgId = uuidv4();
      await run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, tool_calls, thought_signature) VALUES (?, ?, ?, ?, ?, ?)',
        [asstMsgId, conversationId, 'assistant', assistantText || null, JSON.stringify([tc]), turnThoughts]
      );

      if (assistantText) {
        sendEvent(res, 'message', { content: assistantText });
      }

      sendEvent(res, 'tool_start', { id: tc.id, name: tc.name, args: tc.args });

      const sig = toolCallSignature(tc);
      const priorFailures = failureCounts.get(sig) || 0;

      let outcome;
      if (priorFailures >= MAX_IDENTICAL_FAILURES) {
        outcome = {
          ok: false,
          content: `Stopping retry — exact tool call ${tc.name} with identical arguments failed multiple times.`,
          result: { error: 'Duplicate failure threshold exceeded' }
        };
      } else {
        outcome = await executeTool(tc.name, tc.args, userId, conversationId);
      }

      if (outcome.ok) {
        failureCounts.delete(sig);
      } else {
        failureCounts.set(sig, priorFailures + 1);
      }

      sendEvent(res, 'tool_end', {
        id: tc.id,
        name: tc.name,
        ok: outcome.ok,
        content: outcome.content,
        result: outcome.result
      });

      const toolMsgId = uuidv4();
      await run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, tool_results) VALUES (?, ?, ?, ?, ?)',
        [
          toolMsgId,
          conversationId,
          'tool',
          outcome.content,
          JSON.stringify({ tool_call_id: tc.id, name: tc.name, ok: outcome.ok, result: outcome.result })
        ]
      );
    } else {
      finalAnswer = assistantText;
      const finalMsgId = uuidv4();
      await run(
        'INSERT INTO ai_messages (id, conversation_id, role, content, thought_signature) VALUES (?, ?, ?, ?, ?)',
        [finalMsgId, conversationId, 'assistant', finalAnswer || 'Document process completed.', turnThoughts]
      );

      if (finalAnswer) {
        sendEvent(res, 'message', { content: finalAnswer });
      }
      break;
    }

    if (round === maxRounds) {
      limitReached = true;
    }
  }

  await run("UPDATE ai_conversations SET updated_at = datetime('now') WHERE id = ?", [conversationId]);

  sendEvent(res, 'done', { limitReached });

  return {
    reply: finalAnswer || 'Process complete',
    thoughts: accumulatedThoughts,
    limitReached
  };
}

module.exports = {
  processAiChatStream,
  executeTool,
  toolDeclarations,
  callGemini
};

