(function attachProductApp(global) {
  function parseSseChunk(buffer, chunk) {
    const combined = `${buffer || ''}${chunk || ''}`;
    const lines = combined.split('\n');
    const pending = lines.pop() || '';
    const events = [];
    let eventType = '';
    for (const line of lines) {
      if (line.startsWith('event: ')) {
        eventType = line.slice(7);
      } else if (line.startsWith('data: ')) {
        events.push({ type: eventType, data: line.slice(6) });
      }
    }
    return { pending, events };
  }

  function explainHttpStatus(status, detail) {
    const suffix = String(detail || '').trim();
    if (status === 401) return `Achiote needs an API key to answer. ${suffix || 'Enter a valid key, then send again.'}`.trim();
    if (status === 429) return `Rate limit exceeded. ${suffix}`.trim();
    if (status === 413) return `Message is too large. ${suffix}`.trim();
    if (status === 415) return `Server expected JSON but received a different content type. ${suffix}`.trim();
    return `Server error ${status}. ${suffix || 'Could not parse server response'}`.trim();
  }

  function appendChatTurn(history, userMessage, assistantText, maxEntries) {
    const next = [
      ...(Array.isArray(history) ? history : []),
      { role: 'user', content: String(userMessage || '') },
      { role: 'assistant', content: String(assistantText || '') },
    ];
    const limit = Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : 20;
    return next.length > limit ? next.slice(-limit) : next;
  }

  // Condense a Memory Receipt into a compact text summary so a receipt-only turn
  // (no prose) still leaves a non-empty assistant entry in history. Without this,
  // the caller skips appendChatTurn entirely and the user's own message for that
  // turn is dropped, which resets the conversation and loses earlier clues.
  function summarizeReceiptForHistory(receipt) {
    if (!receipt || typeof receipt !== 'object') return '';
    const evidence = receipt.evidence && typeof receipt.evidence === 'object' ? receipt.evidence : {};
    const parts = [];
    const pushList = (label, value) => {
      const items = Array.isArray(value) ? value.filter((entry) => typeof entry === 'string' && entry.trim()) : [];
      if (items.length) parts.push(`${label}: ${items.join('; ')}`);
    };
    pushList('Known', evidence.userSaid);
    pushList('Researched', evidence.researched);
    pushList('Inferred', evidence.inferred);
    pushList('Still unknown', evidence.unknown);
    const taste = receipt.firstTinyTasteTest && typeof receipt.firstTinyTasteTest === 'object'
      ? receipt.firstTinyTasteTest
      : null;
    const cue = taste && (taste.cue || taste.title);
    if (cue) parts.push(`First taste: ${cue}`);
    if (!parts.length) return '';
    const summary = `Memory Receipt so far —\n${parts.join('\n')}`;
    return summary.length > 2000 ? `${summary.slice(0, 2000)}…` : summary;
  }

  // 2026-11-07 audit, ledger row 1: /app showed internal ids where product copy belongs. The
  // progress trace read "Calling build_reconstruction_dossier" and the Memory Receipt showed
  // its raw status token (first_test_ready, which the receipt style uppercases to
  // FIRST_TEST_READY). The helpers below turn ids into readable copy for display only. The
  // ids stay intact in the SSE stream and in the receipt JSON: those are the contract.
  const TOOL_LABELS = {
    plan_tool_workflow: 'Planning the next steps',
    collect_food_memory: 'Reading your memory',
    resolve_dish_name: 'Correcting the likely name',
    plan_dish_research: 'Planning the research',
    build_research_record: 'Researching sources',
    validate_research_record: 'Checking the research',
    extract_research_findings: 'Researching sources',
    build_reconstruction_dossier: 'Separating evidence from inference',
    generate_minimum_viable_nostalgia: 'Building your first taste',
    find_sensory_substitutes: 'Finding closer sensory substitutes',
    source_ingredients: 'Checking where to find ingredients',
    discover_regional_similars: 'Looking for related dishes',
    analyze_nostalgic_dish: 'Weighing the evidence',
    generate_family_followup_questions: 'Writing questions for your family',
    generate_recipe: 'Drafting the recipe',
    validate_recipe_output: 'Checking the recipe',
    build_memory_receipt: 'Writing your Memory Receipt',
    search_web: 'Researching sources',
    reconstruct_food_memory: 'Reconstructing the memory',
  };

  const RECEIPT_STATUS_LABELS = {
    first_test_ready: 'Ready for a first tiny taste test',
    needs_more_clues: 'Needs a few more clues',
    recipe_handoff_ready: 'Ready for the full recipe',
  };

  function ownLabel(table, key) {
    return typeof key === 'string' && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : '';
  }

  // Readable label for a tool id. Unknown or provider-invented ids return '' so the caller
  // falls back to generic copy; a raw id is never rendered.
  function toolLabel(name) {
    return ownLabel(TOOL_LABELS, name);
  }

  // Progress-trace line for a tool_call / tool_result event.
  function toolTraceLine(eventType, name) {
    const label = toolLabel(name);
    if (eventType === 'tool_result') return label ? `${label} · done` : 'Step finished';
    return label || 'Working';
  }

  // Readable label for a Memory Receipt status token. Unknown values return ''.
  function receiptStatusLabel(status) {
    return ownLabel(RECEIPT_STATUS_LABELS, status);
  }

  // 2026-12-10, card t_1e3e7c5b: the hosted demo takes a key, but /app said "Free · no signup" and
  // could not send one. GET /health is public and reports `authEnabled`. The page asks it before
  // anything is sent; these helpers turn that answer into what is true for this server.
  // research-app.js owns the DOM and the request. Content owns these sentences and may reword them.
  const KEY_GATE_COPY = {
    noteUnknown: 'No signup · your words stay your words',
    noteOpen: 'Free · no signup · your words stay your words',
    noteKeyRequired: 'This page does not save your key · your words stay your words',
    keyMissing: 'This Achiote needs an API key before it can answer. Ask whoever runs it for one. Enter the key in the key field, then send again.',
    keyRejected: 'Achiote did not accept that key. Check it and enter it again, or ask whoever runs this Achiote for a new one.',
    serverClosed: 'This Achiote is not open to visitors and does not ask for a key. Ask whoever runs it to open it.',
    forbidden: 'This Achiote refused the request, and a key will not change that. Open this page at the address it is served from, or ask whoever runs it.',
    // Shown while a send waits for /health, and when /health cannot be read at all. The page sends
    // nothing in either state, which both sentences say.
    waitingForKeyRequirement: 'One moment. This page is checking whether this Achiote needs a key before it sends anything.',
    keyRequirementUnknown: 'This page could not find out whether this Achiote needs a key, so nothing was sent. Your words are still in the text box. Try again in a moment, or check your connection.',
  };

  // Tri-state on purpose. true: this server checks keys. false: it does not. null: /health did not
  // say (the request failed, the body was not the expected JSON, or the field is missing), so the
  // page must neither claim "Free" nor claim a key is needed.
  function keyRequirementFromHealth(health) {
    if (!health || typeof health !== 'object') return null;
    if (health.authEnabled === true) return true;
    if (health.authEnabled === false) return false;
    return null;
  }

  // The line under the composer must be true for this server.
  function composerNote(keyRequirement) {
    if (keyRequirement === true) return KEY_GATE_COPY.noteKeyRequired;
    if (keyRequirement === false) return KEY_GATE_COPY.noteOpen;
    return KEY_GATE_COPY.noteUnknown;
  }

  // Plain words for a refused /ask, decided only by what the page knows. A 401 on a server that
  // said it checks keys means no key was entered or the key was not accepted. A 401 on a server
  // that said it checks no keys cannot be a key problem: it refuses visitors. A 403 is this
  // server's origin check (or a proxy in front of it), which no key changes.
  // Returns '' for any other status, so the caller keeps its general failure sentence.
  function explainRefusedAsk(status, keyRequirement, keySent) {
    if (status === 403) return KEY_GATE_COPY.forbidden;
    if (status !== 401) return '';
    if (keyRequirement === false) return KEY_GATE_COPY.serverClosed;
    return keySent ? KEY_GATE_COPY.keyRejected : KEY_GATE_COPY.keyMissing;
  }

  // research-app.js sends nothing while /health is unanswered or unreadable, so a send made in
  // either state waits and is then sent or refused. These are the words it shows meanwhile.
  function waitingForKeyRequirement() {
    return KEY_GATE_COPY.waitingForKeyRequirement;
  }
  function keyRequirementUnknown() {
    return KEY_GATE_COPY.keyRequirementUnknown;
  }

  global.AchioteProductApp = {
    parseSseChunk,
    explainHttpStatus,
    keyRequirementFromHealth,
    composerNote,
    explainRefusedAsk,
    waitingForKeyRequirement,
    keyRequirementUnknown,
    appendChatTurn,
    summarizeReceiptForHistory,
    toolLabel,
    toolTraceLine,
    receiptStatusLabel,
  };
})(typeof window === 'undefined' ? globalThis : window);
