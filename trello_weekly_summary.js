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

/**
 * Resolves assignee names for each completed card.
 * Fetches board members and all board cards (including archived/closed ones)
 * to build lookup tables, falling back to individual fetches if needed.
 */
async function resolveAssignees(boardId, doneActions) {
  // 1. Fetch board members to map member ID -> full name
  const membersUrl = `https://api.trello.com/1/boards/${boardId}/members?key=${apiKey}&token=${token}&fields=fullName`;
  const membersRes = await fetchWithRetry(membersUrl);
  if (!membersRes.ok) {
    throw new Error(`Failed to fetch board members: ${membersRes.statusText} (${membersRes.status})`);
  }
  const members = await membersRes.json();
  const memberMap = new Map(members.map(m => [m.id, m.fullName]));
  
  // 2. Fetch all board cards (state=all) to map card ID -> idMembers
  const cardsUrl = `https://api.trello.com/1/boards/${boardId}/cards?state=all&key=${apiKey}&token=${token}&fields=idMembers`;
  const cardsRes = await fetchWithRetry(cardsUrl);
  if (!cardsRes.ok) {
    throw new Error(`Failed to fetch board cards: ${cardsRes.statusText} (${cardsRes.status})`);
  }
  const cards = await cardsRes.json();
  const cardMap = new Map(cards.map(c => [c.id, c.idMembers]));
  
  const resolvedCards = [];
  
  for (const action of doneActions) {
    const cardId = action.data.card.id;
    const cardName = action.data.card.name;
    const completionDate = action.date;
    
    let idMembers = cardMap.get(cardId);
    
    // Fallback: If the card is not found in the bulk fetch (e.g. deleted), fetch individually
    if (idMembers === undefined) {
      try {
        const cardUrl = `https://api.trello.com/1/cards/${cardId}?key=${apiKey}&token=${token}&fields=idMembers`;
        const cardRes = await fetchWithRetry(cardUrl);
        if (cardRes.ok) {
          const cardData = await cardRes.json();
          idMembers = cardData.idMembers;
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
    
    resolvedCards.push({
      name: cardName,
      assignees: assigneesList,
      completionDate: completionDate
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
  
  markdown += `| Card Name | Assignee(s) | Completion Date |\n`;
  markdown += `| :--- | :--- | :--- |\n`;
  
  for (const card of cardsData) {
    const formattedCompletion = formatDate(card.completionDate);
    // Escape markdown table character
    const escapedName = card.name.replace(/\|/g, '\\|');
    markdown += `| ${escapedName} | ${card.assignees} | ${formattedCompletion} |\n`;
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
    buildMarkdown
  };
}
