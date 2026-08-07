document.addEventListener('DOMContentLoaded', () => {
  // DOM Elements
  const summaryForm = document.getElementById('summary-form');
  const boardSelectTrigger = document.getElementById('board-select-trigger');
  const boardSelectContainer = document.getElementById('board-select-container');
  const boardDropdownMenu = document.getElementById('board-dropdown-menu');
  const boardSearchInput = document.getElementById('board-search');
  const boardOptionsContainer = document.getElementById('board-options');
  const btnSelectAll = document.getElementById('btn-select-all');
  const btnClearAll = document.getElementById('btn-clear-all');
  const startDateInput = document.getElementById('start-date');
  const endDateInput = document.getElementById('end-date');
  const btnGenerate = document.getElementById('btn-generate');
  const btnLoader = btnGenerate.querySelector('.btn-loader');
  const errorAlert = document.getElementById('error-alert');
  const resultsPanel = document.getElementById('results-panel');
  const skeletonPanel = document.getElementById('skeleton-panel');
  const reportRangeBadge = document.getElementById('report-range-badge');
  const boardsSummaryList = document.getElementById('boards-summary-list');
  const btnExportMd = document.getElementById('btn-export-md');


  // State Variables
  let boardsList = [];
  let selectedBoardIds = new Set();
  let generatedData = null;

  // 1. Initialize Dates (Default: rolling 7-day window ending on the current date)
  const today = new Date();
  const formatISODate = (d) => {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };

  endDateInput.value = formatISODate(today);
  const startNow = new Date(today.getTime() - 6 * 24 * 60 * 60 * 1000);
  startDateInput.value = formatISODate(startNow);

  // 2. Fetch boards list on load
  async function fetchBoards() {
    try {
      const response = await fetch('/api/boards');
      if (!response.ok) {
        throw new Error(`Failed to load boards: ${response.statusText}`);
      }
      boardsList = await response.json();
      renderBoardOptions();
    } catch (err) {
      console.error(err);
      boardOptionsContainer.innerHTML = `<div class="loading-spinner-inline" style="color: var(--error-color)">Error loading boards. Make sure API keys are set.</div>`;
    }
  }

  // 3. Render boards as select options
  function renderBoardOptions() {
    boardOptionsContainer.innerHTML = '';
    const searchFilter = boardSearchInput.value.toLowerCase().trim();
    
    const filteredBoards = boardsList.filter(board => 
      board.name.toLowerCase().includes(searchFilter)
    );

    if (filteredBoards.length === 0) {
      boardOptionsContainer.innerHTML = `<div class="loading-spinner-inline">No boards found</div>`;
      return;
    }

    filteredBoards.forEach(board => {
      const option = document.createElement('div');
      option.className = `select-option ${selectedBoardIds.has(board.id) ? 'selected' : ''}`;
      option.dataset.id = board.id;
      
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selectedBoardIds.has(board.id);
      checkbox.addEventListener('click', (e) => e.stopPropagation()); // prevent option click conflict
      
      const span = document.createElement('span');
      span.textContent = board.name;
      
      option.appendChild(checkbox);
      option.appendChild(span);
      
      option.addEventListener('click', () => {
        toggleBoardSelection(board.id);
      });
      
      checkbox.addEventListener('change', () => {
        toggleBoardSelection(board.id);
      });
      
      boardOptionsContainer.appendChild(option);
    });

    updateTriggerText();
  }

  // Toggle single board selection
  function toggleBoardSelection(boardId) {
    if (selectedBoardIds.has(boardId)) {
      selectedBoardIds.delete(boardId);
    } else {
      selectedBoardIds.add(boardId);
    }
    
    // Refresh visual representation
    renderBoardOptions();
  }

  // Update selection trigger text
  function updateTriggerText() {
    const count = selectedBoardIds.size;
    const triggerText = boardSelectTrigger.querySelector('.trigger-text');
    
    if (count === 0) {
      triggerText.textContent = 'Select boards...';
      triggerText.style.color = 'var(--text-muted)';
    } else {
      const selectedNames = boardsList
        .filter(b => selectedBoardIds.has(b.id))
        .map(b => b.name);
      
      if (count <= 2) {
        triggerText.textContent = selectedNames.join(', ');
      } else {
        triggerText.textContent = `${count} boards selected`;
      }
      triggerText.style.color = 'var(--text-main)';
    }
  }

  // Dropdown open/close
  boardSelectTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    boardSelectTrigger.classList.toggle('active');
    boardSelectContainer.classList.toggle('open');
  });

  // Close dropdown on outside click
  document.addEventListener('click', (e) => {
    if (!boardSelectContainer.contains(e.target)) {
      boardSelectTrigger.classList.remove('active');
      boardSelectContainer.classList.remove('open');
    }
  });

  // Board search handler
  boardSearchInput.addEventListener('input', () => {
    renderBoardOptions();
  });

  boardSearchInput.addEventListener('click', (e) => {
    e.stopPropagation(); // prevent closing dropdown
  });

  // Select all boards
  btnSelectAll.addEventListener('click', (e) => {
    e.stopPropagation();
    const searchFilter = boardSearchInput.value.toLowerCase().trim();
    boardsList.forEach(board => {
      if (board.name.toLowerCase().includes(searchFilter)) {
        selectedBoardIds.add(board.id);
      }
    });
    renderBoardOptions();
  });

  // Clear all boards
  btnClearAll.addEventListener('click', (e) => {
    e.stopPropagation();
    selectedBoardIds.clear();
    renderBoardOptions();
  });

  // 4. Form Submission and fetching summary
  summaryForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    
    // Reset alert
    showError(null);

    // Validate selections
    if (selectedBoardIds.size === 0) {
      showError('Please select at least one Trello board.');
      return;
    }

    const startDate = startDateInput.value;
    const endDate = endDateInput.value;

    if (!startDate || !endDate) {
      showError('Please select both start and end dates.');
      return;
    }

    if (new Date(startDate) > new Date(endDate)) {
      showError('Start date must be before or equal to end date.');
      return;
    }

    // Set loading states
    setLoading(true);

    try {
      const response = await fetch('/api/summary', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          boardIds: Array.from(selectedBoardIds),
          startDate,
          endDate
        })
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || `Server responded with ${response.status}`);
      }

      generatedData = await response.json();
      renderSummaryReport(generatedData);
    } catch (err) {
      console.error(err);
      showError(err.message);
      resultsPanel.classList.add('hidden');
    } finally {
      setLoading(false);
    }
  });

  // Loading toggler
  function setLoading(isLoading) {
    if (isLoading) {
      btnGenerate.disabled = true;
      btnLoader.classList.remove('hidden');
      skeletonPanel.classList.remove('hidden');
      resultsPanel.classList.add('hidden');
    } else {
      btnGenerate.disabled = false;
      btnLoader.classList.add('hidden');
      skeletonPanel.classList.add('hidden');
    }
  }

  // Error alert utility
  function showError(msg) {
    if (msg) {
      errorAlert.textContent = msg;
      errorAlert.classList.remove('hidden');
      errorAlert.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else {
      errorAlert.textContent = '';
      errorAlert.classList.add('hidden');
    }
  }

  // 5. Render summary results
  function renderSummaryReport(data) {
    boardsSummaryList.innerHTML = '';
    
    // Set date range badge
    reportRangeBadge.textContent = `${data.startDate} to ${data.endDate}`;

    data.boards.forEach(board => {
      const boardSection = document.createElement('div');
      boardSection.className = 'board-section';

      // Board Header
      const headerContainer = document.createElement('div');
      headerContainer.className = 'board-title-container';
      
      const boardIcon = document.createElement('span');
      boardIcon.className = 'board-icon';
      boardIcon.textContent = '📋';
      
      const boardTitle = document.createElement('h3');
      boardTitle.textContent = board.boardName;

      headerContainer.appendChild(boardIcon);
      headerContainer.appendChild(boardTitle);
      boardSection.appendChild(headerContainer);

      if (board.error) {
        const errorDiv = document.createElement('div');
        errorDiv.className = 'alert alert-error';
        errorDiv.textContent = `Error fetching list: ${board.error}`;
        boardSection.appendChild(errorDiv);
        boardsSummaryList.appendChild(boardSection);
        return;
      }

      // Check if board has any entries
      if (!board.members || board.members.length === 0) {
        const emptyDiv = document.createElement('div');
        emptyDiv.className = 'board-empty-state';
        emptyDiv.textContent = 'No cards completed on this board in the specified date range.';
        boardSection.appendChild(emptyDiv);
        boardsSummaryList.appendChild(boardSection);
        return;
      }

      // Members Grid
      const membersGrid = document.createElement('div');
      membersGrid.className = 'members-grid';

      board.members.forEach(member => {
        // Double check to only show members that have cards completed
        if (!member.cards || member.cards.length === 0) return;

        const memberCard = document.createElement('div');
        memberCard.className = 'member-card glass-card';

        // Member Header
        const memberHeader = document.createElement('div');
        memberHeader.className = 'member-card-header';

        const nameWrapper = document.createElement('div');
        nameWrapper.className = 'member-name';

        // Avatar/fallback circle
        const avatar = document.createElement('div');
        avatar.className = `member-avatar-fallback ${member.memberName === 'Unassigned' ? 'unassigned-avatar' : ''}`;
        
        // Initials or emoji fallback
        if (member.memberName === 'Unassigned') {
          avatar.textContent = '👤';
        } else {
          avatar.textContent = member.memberName.split(' ').map(n => n[0]).join('').substring(0, 2).toUpperCase();
        }

        const nameSpan = document.createElement('span');
        nameSpan.textContent = member.memberName;

        nameWrapper.appendChild(avatar);
        nameWrapper.appendChild(nameSpan);

        const countBadge = document.createElement('span');
        countBadge.className = 'card-count-badge';
        countBadge.textContent = `${member.cards.length} ${member.cards.length === 1 ? 'card' : 'cards'}`;

        memberHeader.appendChild(nameWrapper);
        memberHeader.appendChild(countBadge);
        memberCard.appendChild(memberHeader);

        // Cards completed list
        const cardsList = document.createElement('ul');
        cardsList.className = 'member-cards-list';

        member.cards.forEach(card => {
          const cardItem = document.createElement('li');
          cardItem.className = 'card-item expandable';

          const cardName = document.createElement('div');
          cardName.className = 'card-name-text';
          cardName.innerHTML = `<span>${card.name}</span> <span class="expand-chevron">▼</span>`;

          const cardCompletion = document.createElement('div');
          cardCompletion.className = 'card-completion';
          
          const formattedDate = new Date(card.completionDate).toLocaleDateString(undefined, {
            year: 'numeric',
            month: 'short',
            day: 'numeric'
          });
          cardCompletion.innerHTML = `<span>📅</span> Completed on ${formattedDate}`;

          cardItem.appendChild(cardName);
          cardItem.appendChild(cardCompletion);

          // Summary Drawer Element
          const drawer = document.createElement('div');
          drawer.className = 'card-summary-drawer';
          
          const drawerContent = document.createElement('div');
          drawerContent.className = 'card-summary-content';
          
          // Pre-populate if already cached/generated
          if (card.summary) {
            const formattedSummary = card.summary.replace(/\n/g, '<br>');
            drawerContent.innerHTML = `<p>${formattedSummary}</p>`;
          } else {
            drawerContent.innerHTML = '';
          }
          
          drawer.appendChild(drawerContent);
          cardItem.appendChild(drawer);

          // Click handler: toggle accordion state and fetch summary on-demand if empty
          cardItem.addEventListener('click', async (e) => {
            // Ignore click inside the drawer content itself
            if (e.target.closest('.card-summary-drawer')) return;
            
            const isExpanding = !cardItem.classList.contains('expanded');
            cardItem.classList.toggle('expanded');

            if (isExpanding && !card.summary) {
              // Render loading spinner & helper text
              drawerContent.innerHTML = `
                <div class="summary-loader">
                  <div class="summary-spinner"></div>
                  <span>AI is generating the summary...</span>
                </div>
              `;

              try {
                const response = await fetch('/api/card/summary', {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json'
                  },
                  body: JSON.stringify({
                    cardId: card.id,
                    name: card.name,
                    desc: card.desc
                  })
                });

                if (!response.ok) {
                  throw new Error('Failed to generate summary.');
                }

                const resData = await response.json();
                card.summary = resData.summary || 'No summary returned.';
                
                // Cache locally and display summary text
                const formattedSummary = card.summary.replace(/\n/g, '<br>');
                drawerContent.innerHTML = `<p>${formattedSummary}</p>`;
              } catch (err) {
                console.error(err);
                drawerContent.innerHTML = `<span style="color: var(--error-color)">[AI Summary Generation Failed] Click to try again.</span>`;
                cardItem.classList.remove('expanded');
              }
            }
          });

          cardsList.appendChild(cardItem);
        });

        memberCard.appendChild(cardsList);
        membersGrid.appendChild(memberCard);
      });

      boardSection.appendChild(membersGrid);
      boardsSummaryList.appendChild(boardSection);
    });

    resultsPanel.classList.remove('hidden');
    resultsPanel.scrollIntoView({ behavior: 'smooth' });
  }

  // 6. Export Report to Markdown
  btnExportMd.addEventListener('click', () => {
    if (!generatedData) return;

    let markdown = `# Trello Weekly Summary Report\n`;
    markdown += `**Date Range:** ${generatedData.startDate} to ${generatedData.endDate}\n\n`;

    generatedData.boards.forEach(board => {
      markdown += `## Board: ${board.boardName}\n\n`;

      if (board.error) {
        markdown += `> [!WARNING]\n`;
        markdown += `> Failed to parse cards: ${board.error}\n\n`;
        return;
      }

      if (!board.members || board.members.length === 0) {
        markdown += `*No cards completed on this board in the specified date range.*\n\n`;
        return;
      }

      board.members.forEach(member => {
        if (!member.cards || member.cards.length === 0) return;
        
        markdown += `### Member: ${member.memberName}\n\n`;
        markdown += `| Card Name | Completion Date | Summary |\n`;
        markdown += `| :--- | :--- | :--- |\n`;

        member.cards.forEach(card => {
          const formattedCompletion = card.completionDate.split('T')[0];
          // Escape markdown table character
          const escapedName = card.name.replace(/\|/g, '\\|');
          
          // Format summary for markdown table cell (replace newlines with <br> and escape pipes)
          const escapedSummary = (card.summary || '')
            .replace(/\|/g, '\\|')
            .replace(/\n/g, '<br>');
            
          const detailsSummary = `<details><summary>View Summary</summary><br><div style="max-height: 120px; overflow-y: auto;">${escapedSummary}</div></details>`;
          
          markdown += `| ${escapedName} | ${formattedCompletion} | ${detailsSummary} |\n`;
        });
        
        markdown += `\n`;
      });

      markdown += `---\n\n`;
    });

    // Create custom download name
    const now = new Date();
    const day = String(now.getDate()).padStart(2, '0');
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const year = now.getFullYear();
    const downloadName = `${day}-${month}-${year}-Trello Weekly Summary.md`;

    // Trigger file download
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8;' });
    const link = document.createElement('a');
    if (link.download !== undefined) {
      const url = URL.createObjectURL(blob);
      link.setAttribute('href', url);
      link.setAttribute('download', downloadName);
      link.style.visibility = 'hidden';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  });



  // Start initialization
  fetchBoards();
});
