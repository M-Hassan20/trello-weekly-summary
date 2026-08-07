const express = require('express');
const fs = require('fs');
const path = require('path');

// Load environment variables from .env if present
try {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
} catch (err) {
  console.warn('[Warning] process.loadEnvFile not supported or failed to load .env natively.');
}

const {
  apiKey,
  token,
  fetchWithRetry,
  getDoneListId,
  getDoneActions,
  resolveAssignees,
  generateSummaryWithGemini,
  summaryCache,
  saveCache,
  loadCache
} = require('./trello_weekly_summary.js');

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware for parsing JSON requests
app.use(express.json());

// Serve static frontend files
app.use(express.static(path.join(__dirname, 'public')));

/**
 * GET /api/boards
 * Returns all boards associated with the Trello token.
 */
app.get('/api/boards', async (req, res) => {
  if (!apiKey || !token) {
    return res.status(500).json({ error: 'TRELLO_API_KEY and TRELLO_TOKEN environment variables must be set.' });
  }
  
  try {
    const url = `https://api.trello.com/1/members/me/boards?key=${apiKey}&token=${token}&fields=name`;
    const response = await fetchWithRetry(url);
    if (!response.ok) {
      throw new Error(`Failed to retrieve boards list: ${response.statusText} (${response.status})`);
    }
    
    const boards = await response.json();
    // Sort boards alphabetically
    boards.sort((a, b) => a.name.localeCompare(b.name));
    res.json(boards);
  } catch (err) {
    console.error('Error fetching Trello boards:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/summary
 * Accepts: { boardIds: [...], startDate: "YYYY-MM-DD", endDate: "YYYY-MM-DD" }
 * Returns summary grouped by board, then grouped by member.
 */
app.post('/api/summary', async (req, res) => {
  if (!apiKey || !token) {
    return res.status(500).json({ error: 'TRELLO_API_KEY and TRELLO_TOKEN environment variables must be set.' });
  }

  const { boardIds, startDate, endDate } = req.body;
  
  if (!boardIds || !Array.isArray(boardIds) || boardIds.length === 0) {
    return res.status(400).json({ error: 'boardIds must be a non-empty array of board IDs.' });
  }
  
  if (!startDate || !endDate) {
    return res.status(400).json({ error: 'Both startDate and endDate are required.' });
  }
  
  const start = new Date(`${startDate}T00:00:00`);
  const end = new Date(`${endDate}T23:59:59.999`);
  
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    return res.status(400).json({ error: 'Invalid start or end date format.' });
  }
  
  try {
    const results = [];
    
    for (const boardId of boardIds) {
      // Get board name
      const boardUrl = `https://api.trello.com/1/boards/${boardId}?key=${apiKey}&token=${token}&fields=name`;
      const boardRes = await fetchWithRetry(boardUrl);
      if (!boardRes.ok) {
        throw new Error(`Failed to fetch board details for ID ${boardId}: ${boardRes.statusText}`);
      }
      const boardInfo = await boardRes.json();
      const boardName = boardInfo.name;
      
      let doneListId;
      try {
        doneListId = await getDoneListId(boardId);
      } catch (err) {
        // If board has no "Done" list, report the error inline and continue
        results.push({
          boardId,
          boardName,
          error: err.message,
          members: []
        });
        continue;
      }
      
      const doneActions = await getDoneActions(boardId, doneListId, start, end);
      const resolvedCards = await resolveAssignees(boardId, doneActions, false);
      
      // Sort cards by completion date ascending
      resolvedCards.sort((a, b) => new Date(a.completionDate) - new Date(b.completionDate));
      
      // Group cards by member
      const memberGrouping = {};
      
      for (const card of resolvedCards) {
        const assignees = card.assignees === 'Unassigned' ? ['Unassigned'] : card.assignees.split(', ');
        for (const memberName of assignees) {
          if (!memberGrouping[memberName]) {
            memberGrouping[memberName] = [];
          }
          memberGrouping[memberName].push({
            id: card.id,
            name: card.name,
            completionDate: card.completionDate,
            assignees: card.assignees,
            desc: card.desc || '',
            summary: card.summary || ''
          });
        }
      }
      
      // Map groupings into an array of { memberName, cards: [...] }
      const membersArray = Object.keys(memberGrouping).map(memberName => ({
        memberName,
        cards: memberGrouping[memberName]
      }));
      
      // Sort alphabetically, with Unassigned at the end
      membersArray.sort((a, b) => {
        if (a.memberName === 'Unassigned') return 1;
        if (b.memberName === 'Unassigned') return -1;
        return a.memberName.localeCompare(b.memberName);
      });
      
      results.push({
        boardId,
        boardName,
        members: membersArray
      });
    }
    
    res.json({
      startDate,
      endDate,
      boards: results
    });
    
  } catch (err) {
    console.error('Error generating summary:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/card/summary
 * Generates/Retrieves a concise summary for a single Trello card on-demand.
 * Accepts: { cardId, name, desc }
 */
app.post('/api/card/summary', async (req, res) => {
  const { cardId, name, desc } = req.body;
  if (!cardId) {
    return res.status(400).json({ error: 'cardId is required.' });
  }

  try {
    // Check if cached summary exists and is valid
    loadCache();
    const cached = summaryCache[cardId];
    if (cached && !cached.startsWith('[AI Summary Generation Failed]')) {
      return res.json({ summary: cached });
    }

    // Fetch card details (including attachments and comments) from Trello
    const cardUrl = `https://api.trello.com/1/cards/${cardId}?key=${apiKey}&token=${token}&fields=desc&attachments=true&actions=commentCard`;
    const cardRes = await fetchWithRetry(cardUrl);
    let attachments = [];
    let comments = [];
    let cardDesc = desc || '';
    if (cardRes.ok) {
      const cardData = await cardRes.json();
      attachments = cardData.attachments || [];
      cardDesc = cardData.desc || cardDesc;
      comments = (cardData.actions || [])
        .filter(a => a.type === 'commentCard')
        .map(a => `${a.memberCreator?.fullName || 'Unknown'}: ${a.data?.text || ''}`);
    }

    // Generate summary using Gemini
    const summary = await generateSummaryWithGemini(name || 'Card', cardDesc, attachments, comments);

    // Save to cache ONLY if successful
    if (!summary.startsWith('[AI Summary Generation Failed]')) {
      summaryCache[cardId] = summary;
      saveCache();
    }

    res.json({ summary });
  } catch (err) {
    console.error('Error generating card summary on demand:', err);
    res.status(500).json({ error: err.message });
  }
});

// Start Server
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
  });
}

module.exports = app;
