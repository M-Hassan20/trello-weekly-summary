#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

// Try loading environment variables from .env file natively if it exists
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
} catch (err) {
  // If process.loadEnvFile is not supported or fails, proceed using existing process.env
}

const apiKey = process.env.TRELLO_API_KEY;
const token = process.env.TRELLO_TOKEN;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Normalizes name by stripping special characters (keeps letters, numbers, spaces)
 * and trims whitespace. Matches are case-sensitive.
 */
function normalizeName(name) {
  if (!name) return "";
  return name.replace(/[^a-zA-Z0-9 ]/g, '');
}

/**
 * Fetch utility wrapper with retry-backoff logic for 429 rate limit errors
 */
async function fetchWithRetry(url, options = {}, retries = 5, delay = 1000) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, options);
      if (res.status === 429) {
        const retryAfter = res.headers.get('retry-after');
        const waitTime = retryAfter ? parseInt(retryAfter, 10) * 1000 : delay * Math.pow(2, i);
        console.warn(`[Warning] Rate limit (429) hit. Retrying in ${waitTime}ms...`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
        continue;
      }
      return res;
    } catch (err) {
      if (i === retries - 1) throw err;
      const waitTime = delay * Math.pow(2, i);
      console.warn(`[Warning] Request error: ${err.message}. Retrying in ${waitTime}ms...`);
      await new Promise(resolve => setTimeout(resolve, waitTime));
    }
  }
  return fetch(url, options); // Final fallback attempt
}

/**
 * Parse CLI Arguments: supports both '--arg val' and '--arg=val'
 */
function parseArgs() {
  const args = process.argv.slice(2);
  const parsed = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const parts = arg.split('=');
      const key = parts[0];
      const val = parts.length > 1 ? parts.slice(1).join('=') : args[++i];

      if (key === '--board-name') {
        parsed.boardName = val;
      } else if (key === '--start-date') {
        parsed.startDate = val;
      } else if (key === '--end-date') {
        parsed.endDate = val;
      } else if (key === '--output') {
        parsed.output = val;
      }
    }
  }
  return parsed;
}

/**
 * Resolves the Trello Board ID from a human-readable Board Name.
 * Strips special characters to compare normalized board names.
 */
async function resolveBoardId(boardName) {
  const url = `https://api.trello.com/1/members/me/boards?key=${apiKey}&token=${token}&fields=name`;
  const res = await fetchWithRetry(url);
  if (!res.ok) {
    throw new Error(`Failed to retrieve boards list: ${res.statusText} (${res.status})`);
  }

  const boards = await res.json();
  const normalizedInput = normalizeName(boardName);
  const matches = boards.filter(b => normalizeName(b.name) === normalizedInput);

  if (matches.length === 0) {
    const available = boards.map(b => `  - "${b.name}"`).join('\n');
    throw new Error(
      `Board "${boardName}" not found (normalized: "${normalizedInput}").\nAvailable boards:\n${available}`
    );
  }

  if (matches.length > 1) {
    const rawNames = matches.map(b => `  - "${b.name}" (ID: ${b.id})`).join('\n');
    throw new Error(
      `Multiple boards match the normalized board name "${normalizedInput}". Please disambiguate:\n${rawNames}`
    );
  }

  return matches[0].id;
}

/**
 * Resolves the "Done" list ID on the specified board (case-insensitive).
 */
async function getDoneListId(boardId) {
  const url = `https://api.trello.com/1/boards/${boardId}/lists?key=${apiKey}&token=${token}&fields=name`;
  const res = await fetchWithRetry(url);
  if (!res.ok) {
    throw new Error(`Failed to retrieve board lists: ${res.statusText} (${res.status})`);
  }

  const lists = await res.json();
  const doneList = lists.find(l => l.name.toLowerCase() === 'done');

  if (!doneList) {
    throw new Error(
      `No list named "Done" (case-insensitive) found on the board. Available lists: ${lists.map(l => l.name).join(', ')}`
    );
  }

  return doneList.id;
}

/**
 * Fetches all actions of type updateCard:idList on the board, paginating backward
 * in time, and filters actions matching the target date range and "Done" list.
 * Deduplicates to keep only the most recent move to Done per card.
 */
async function getDoneActions(boardId, doneListId, startDate, endDate) {
  const allDoneActions = [];
  let before = null;
  let keepFetching = true;

  while (keepFetching) {
    let url = `https://api.trello.com/1/boards/${boardId}/actions?key=${apiKey}&token=${token}&filter=updateCard:idList&limit=1000`;
    if (before) {
      url += `&before=${before}`;
    }

    const res = await fetchWithRetry(url);
    if (!res.ok) {
      throw new Error(`Failed to retrieve actions: ${res.statusText} (${res.status})`);
    }

    const actions = await res.json();
    if (actions.length === 0) {
      break;
    }

    for (const action of actions) {
      const actionDate = new Date(action.date);

      // Stop paginating if actions are older than the start date
      if (actionDate < startDate) {
        keepFetching = false;
        break;
      }

      // Filter actions within date range (inclusive)
      if (actionDate >= startDate && actionDate <= endDate) {
        if (action.data && action.data.listAfter && action.data.listAfter.id === doneListId) {
          allDoneActions.push(action);
        }
      }
    }

    if (keepFetching) {
      before = actions[actions.length - 1].id;
    }
  }

  // Deduplicate: Keep only the most recent move to Done for each card.
  // Since we traverse newest to oldest, the first action encountered per card ID is the most recent.
  const uniqueCardMoves = new Map();
  for (const action of allDoneActions) {
    const cardId = action.data.card.id;
    if (!uniqueCardMoves.has(cardId)) {
      uniqueCardMoves.set(cardId, action);
    }
  }

  return Array.from(uniqueCardMoves.values());
}

// ── Cache Logic & Helpers ──────────────────────────────────────────
const CACHE_FILE = path.join(__dirname, '.summary_cache.json');
let summaryCache = {};

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const data = fs.readFileSync(CACHE_FILE, 'utf8');
      summaryCache = JSON.parse(data);
    }
  } catch (err) {
    console.warn('[Warning] Failed to load summary cache:', err.message);
  }
}

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(summaryCache, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Warning] Failed to save summary cache:', err.message);
  }
}

/**
 * Helper to download Trello attachment and convert to Base64
 */
async function downloadAttachmentAsBase64(url) {
  let finalUrl = url;
  if (url.includes('trello.com')) {
    finalUrl = url.includes('?')
      ? `${url}&key=${apiKey}&token=${token}`
      : `${url}?key=${apiKey}&token=${token}`;
  }

  const res = await fetchWithRetry(finalUrl);
  if (!res.ok) {
    throw new Error(`Failed to download attachment: ${res.statusText}`);
  }
  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer).toString('base64');
}

function truncateDescription(desc) {
  if (!desc) return 'No description provided.';
  const lines = desc.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return 'No description provided.';

  const combined = lines.join(' ');
  const sentences = combined.match(/[^.!?]+[.!?]+/g);
  if (sentences && sentences.length > 0) {
    const brief = sentences.slice(0, 2).join(' ');
    if (brief.length > 150) {
      return brief.substring(0, 150) + '...';
    }
    return brief;
  }
  return combined.length > 150 ? combined.substring(0, 150) + '...' : combined;
}

/**
 * Generate a 5-6 line concise summary of what was completed, using Gemini API
 */
async function generateSummaryWithGemini(cardName, cardDesc, attachments, comments = []) {
  const geminiApiKey = process.env.GEMINI_API_KEY;
  if (!geminiApiKey) {
    const preview = truncateDescription(cardDesc);
    return `[AI Summary Generation Failed: API Key not set] ${preview}`;
  }

  const parts = [];
  const externalLinks = [];

  parts.push({
    text: `You are an expert project assistant.
Analyze the following Trello card details, comments, and its attachments to generate a concise, 5-6 line summary of exactly what was completed in the task.

Card Name: ${cardName}
Card Description: ${cardDesc || 'No description provided.'}`
  });

  for (const att of attachments) {
    if (att.isUpload && att.url) {
      if (att.bytes && att.bytes > 10 * 1024 * 1024) {
        continue;
      }

      const mime = att.mimeType || '';
      const isSupportedMime =
        mime.startsWith('image/') ||
        mime === 'application/pdf' ||
        mime.startsWith('text/') ||
        mime === 'application/json';

      if (isSupportedMime) {
        try {
          const base64Data = await downloadAttachmentAsBase64(att.url);
          parts.push({
            inlineData: {
              mimeType: mime,
              data: base64Data
            }
          });
        } catch (err) {
          // Ignore individual download failures
        }
      }
    } else if (att.url) {
      externalLinks.push(`- ${att.name || 'Link'}: ${att.url}`);
    }
  }

  if (externalLinks.length > 0) {
    parts[0].text += `\n\nExternal Links:\n${externalLinks.join('\n')}`;
  }

  if (comments && comments.length > 0) {
    parts[0].text += `\n\nCard Comments:\n${comments.join('\n')}`;
  }

  parts[0].text += `\n\nInstructions:
1. Focus strictly on "what was completed" in this task based on the card details, comments, and the contents of the attachments.
2. Be highly insightful, extremely concise, and direct, avoiding any fluff or generic descriptions.
3. The summary must be short and MUST NOT exceed 2-3 lines at max (do not exceed this limit).
4. Do not include any greeting, introduction, or markdown header. Start directly with the summary.`;

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiApiKey}`;
    const response = await fetchWithRetry(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        contents: [
          {
            parts: parts
          }
        ]
      })
    });

    if (!response.ok) {
      throw new Error(`Gemini API returned status ${response.status}`);
    }

    const resData = await response.json();
    const generatedText = resData.candidates?.[0]?.content?.parts?.[0]?.text;

    if (generatedText) {
      return generatedText.trim();
    }
    throw new Error('Empty response from Gemini');
  } catch (err) {
    console.error(`[AI Error] Summary generation failed for "${cardName}":`, err.message);
    const preview = truncateDescription(cardDesc);
    return `[AI Summary Generation Failed] ${preview}`;
  }
}

/**
 * Resolves assignee names for each completed card.
 * Fetches board members and all board cards (including archived/closed ones)
 * to build lookup tables, falling back to individual fetches if needed.
 */
async function resolveAssignees(boardId, doneActions, generateAI = true) {
  // 1. Fetch board members to map member ID -> full name
  const membersUrl = `https://api.trello.com/1/boards/${boardId}/members?key=${apiKey}&token=${token}&fields=fullName`;
  const membersRes = await fetchWithRetry(membersUrl);
  if (!membersRes.ok) {
    throw new Error(`Failed to fetch board members: ${membersRes.statusText} (${membersRes.status})`);
  }
  const members = await membersRes.json();
  const memberMap = new Map(members.map(m => [m.id, m.fullName]));

  // 2. Fetch all board cards (state=all) to map card ID -> idMembers, desc, attachments, and comments (via actions)
  const cardsUrl = `https://api.trello.com/1/boards/${boardId}/cards?state=all&key=${apiKey}&token=${token}&fields=idMembers,desc&attachments=true&actions=commentCard`;
  const cardsRes = await fetchWithRetry(cardsUrl);
  if (!cardsRes.ok) {
    throw new Error(`Failed to fetch board cards: ${cardsRes.statusText} (${cardsRes.status})`);
  }
  const cards = await cardsRes.json();
  const cardMap = new Map(cards.map(c => [c.id, { 
    idMembers: c.idMembers, 
    desc: c.desc, 
    attachments: c.attachments || [],
    comments: (c.actions || [])
      .filter(a => a.type === 'commentCard')
      .map(a => `${a.memberCreator?.fullName || 'Unknown'}: ${a.data?.text || ''}`)
  }]));

  const resolvedCards = [];
  loadCache();

  for (const action of doneActions) {
    const cardId = action.data.card.id;
    const cardName = action.data.card.name;
    const completionDate = action.date;

    let cardData = cardMap.get(cardId);
    let idMembers;
    let cardDesc = '';
    let cardAttachments = [];
    let cardComments = [];

    if (cardData !== undefined) {
      idMembers = cardData.idMembers;
      cardDesc = cardData.desc;
      cardAttachments = cardData.attachments;
      cardComments = cardData.comments || [];
    } else {
      // Fallback: If the card is not found in the bulk fetch (e.g. deleted), fetch individually
      try {
        const cardUrl = `https://api.trello.com/1/cards/${cardId}?key=${apiKey}&token=${token}&fields=idMembers,desc&attachments=true&actions=commentCard`;
        const cardRes = await fetchWithRetry(cardUrl);
        if (cardRes.ok) {
          const fetchedCard = await cardRes.json();
          idMembers = fetchedCard.idMembers;
          cardDesc = fetchedCard.desc;
          cardAttachments = fetchedCard.attachments || [];
          cardComments = (fetchedCard.actions || [])
            .filter(a => a.type === 'commentCard')
            .map(a => `${a.memberCreator?.fullName || 'Unknown'}: ${a.data?.text || ''}`);
        } else {
          idMembers = [];
        }
      } catch (err) {
        idMembers = [];
      }
    }

    // Resolve member IDs to full names
    let assigneesList = "Unassigned";
    if (idMembers && idMembers.length > 0) {
      const names = [];
      for (const mId of idMembers) {
        if (memberMap.has(mId)) {
          names.push(memberMap.get(mId));
        } else {
          // Extra fallback for external/removed members
          try {
            const memberUrl = `https://api.trello.com/1/members/${mId}?key=${apiKey}&token=${token}&fields=fullName`;
            const mRes = await fetchWithRetry(memberUrl);
            if (mRes.ok) {
              const mData = await mRes.json();
              names.push(mData.fullName);
              memberMap.set(mId, mData.fullName); // Cache
            } else {
              names.push(`Unknown Member (${mId})`);
            }
          } catch (err) {
            names.push(`Unknown Member (${mId})`);
          }
        }
      }
      if (names.length > 0) {
        assigneesList = names.join(', ');
      }
    }

    // Retrieve/Generate AI summary (caching results to avoid redundant API calls)
    let summary = '';
    const cached = summaryCache[cardId];
    if (cached && !cached.startsWith('[AI Summary Generation Failed]')) {
      summary = cached;
    } else if (generateAI) {
      // Throttle: wait 4.5 seconds (4500ms) before calling Gemini to respect the 15 RPM free rate limit
      console.log(`Generating AI summary for card: "${cardName}" (throttling rate-limit)...`);
      await sleep(4500);
      summary = await generateSummaryWithGemini(cardName, cardDesc, cardAttachments, cardComments);

      // Only cache successful summaries
      if (!summary.startsWith('[AI Summary Generation Failed]')) {
        summaryCache[cardId] = summary;
        saveCache();
      }
    } else {
      // Fast path: if not cached, leave it empty for on-demand generation in background
      summary = '';
    }

    resolvedCards.push({
      id: cardId,
      name: cardName,
      assignees: assigneesList,
      completionDate: completionDate,
      desc: cardDesc || '',
      summary: summary
    });
  }

  return resolvedCards;
}

/**
 * Format local date representation YYYY-MM-DD
 */
function formatDate(date) {
  const d = new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Builds the Markdown weekly summary report.
 */
function buildMarkdown(boardName, startDate, endDate, cardsData) {
  const formattedStart = formatDate(startDate);
  const formattedEnd = formatDate(endDate);

  let markdown = `# Trello Weekly Summary: ${boardName}\n`;
  markdown += `**Date Range:** ${formattedStart} to ${formattedEnd}\n\n`;

  markdown += `| Card Name | Assignee(s) | Completion Date | Summary |\n`;
  markdown += `| :--- | :--- | :--- | :--- |\n`;

  for (const card of cardsData) {
    const formattedCompletion = formatDate(card.completionDate);
    // Escape markdown table character
    const escapedName = card.name.replace(/\|/g, '\\|');

    // Format summary for markdown table cell (replace newlines with <br> and escape pipes)
    const escapedSummary = (card.summary || '')
      .replace(/\|/g, '\\|')
      .replace(/\n/g, '<br>');

    const detailsSummary = `<details><summary>View Summary</summary><br><div style="max-height: 120px; overflow-y: auto;">${escapedSummary}</div></details>`;

    markdown += `| ${escapedName} | ${card.assignees} | ${formattedCompletion} | ${detailsSummary} |\n`;
  }

  return markdown;
}

/**
 * Main execution flow
 */
async function main() {
  if (!apiKey || !token) {
    console.error("Error: TRELLO_API_KEY and TRELLO_TOKEN environment variables must be set.");
    process.exit(1);
  }

  const args = parseArgs();

  if (!args.boardName) {
    console.error("Error: --board-name is required.");
    console.error("Usage: node trello_weekly_summary.js --board-name <name> [--start-date YYYY-MM-DD --end-date YYYY-MM-DD] [--output <path>]");
    process.exit(1);
  }

  let startDate, endDate;
  if (args.startDate || args.endDate) {
    if (!args.startDate || !args.endDate) {
      console.error("Error: Both --start-date and --end-date must be provided together, or neither.");
      process.exit(1);
    }

    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateRegex.test(args.startDate) || !dateRegex.test(args.endDate)) {
      console.error("Error: Dates must be in YYYY-MM-DD format.");
      process.exit(1);
    }

    startDate = new Date(`${args.startDate}T00:00:00`);
    endDate = new Date(`${args.endDate}T23:59:59.999`);

    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      console.error("Error: Invalid start or end date.");
      process.exit(1);
    }

    if (startDate > endDate) {
      console.error("Error: Start date must be before or equal to end date.");
      process.exit(1);
    }
  } else {
    // Default: rolling 7-day window ending on the current date
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');

    endDate = new Date(`${year}-${month}-${day}T23:59:59.999`);

    const startNow = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
    const sYear = startNow.getFullYear();
    const sMonth = String(startNow.getMonth() + 1).padStart(2, '0');
    const sDay = String(startNow.getDate()).padStart(2, '0');
    startDate = new Date(`${sYear}-${sMonth}-${sDay}T00:00:00`);
  }

  try {
    const boardId = await resolveBoardId(args.boardName);
    const doneListId = await getDoneListId(boardId);

    const doneActions = await getDoneActions(boardId, doneListId, startDate, endDate);
    const resolvedCards = await resolveAssignees(boardId, doneActions);

    // Sort by completion date ascending
    resolvedCards.sort((a, b) => new Date(a.completionDate) - new Date(b.completionDate));

    const markdown = buildMarkdown(args.boardName, startDate, endDate, resolvedCards);

    const now = new Date();
    const day = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const year = now.getFullYear();
    const fileName = `${day}-${month}-${year}-Trello Weekly Summary.md`;

    let outputPath;
    if (args.output) {
      try {
        if (fs.existsSync(args.output) && fs.lstatSync(args.output).isDirectory()) {
          outputPath = path.join(args.output, fileName);
        } else {
          outputPath = path.join(path.dirname(args.output), fileName);
        }
      } catch (err) {
        outputPath = path.join(process.cwd(), fileName);
      }
    } else {
      outputPath = path.join(process.cwd(), fileName);
    }

    fs.writeFileSync(outputPath, markdown, 'utf8');
    console.log(`Summary successfully written to: ${outputPath}`);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    apiKey,
    token,
    fetchWithRetry,
    resolveBoardId,
    getDoneListId,
    getDoneActions,
    resolveAssignees,
    buildMarkdown,
    generateSummaryWithGemini,
    downloadAttachmentAsBase64,
    summaryCache,
    saveCache,
    loadCache
  };
}
