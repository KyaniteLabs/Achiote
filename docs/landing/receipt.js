function decodeReceipt() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const encoded = hash.get('data');
  if (!encoded) return null;
  try {
    const json = decodeURIComponent(escape(atob(encoded)));
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function list(items) {
  if (!Array.isArray(items) || items.length === 0) return '<p class="empty">None recorded.</p>';
  return `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

function section(label, body) {
  return `<section class="panel"><div class="label">${label}</div>${body}</section>`;
}

const receipt = decodeReceipt();
const root = document.getElementById('receipt-root');

if (receipt && root) {
  const firstTest = receipt.firstTinyTasteTest
    ? `<p><strong>${escapeHtml(receipt.firstTinyTasteTest.title)}</strong><br>${escapeHtml(receipt.firstTinyTasteTest.cue)}<br><span class="empty">${escapeHtml(receipt.firstTinyTasteTest.estimatedTime)}</span></p>`
    : '<p class="empty">Not ready yet. Answer the family questions first.</p>';
  // 2026-11-07 audit, ledger row 1: the receipt's status token is internal. Show readable
  // copy and keep the token itself only in the receipt data.
  const statusCopy = (window.AchioteProductApp && typeof window.AchioteProductApp.receiptStatusLabel === 'function'
    && window.AchioteProductApp.receiptStatusLabel(receipt.status)) || 'Not recorded';
  root.className = '';
  root.innerHTML = [
    section('Status', `<p>${escapeHtml(statusCopy)}</p><p class="empty">${escapeHtml(receipt.createdAt || '')}</p>`),
    '<div class="grid">',
    section('User-said', list(receipt.evidence?.userSaid)),
    section('Inferred', list(receipt.evidence?.inferred)),
    section('Researched', list(receipt.evidence?.researched)),
    section('Unknown', list(receipt.evidence?.unknown)),
    '</div>',
    section('Family Questions', list(receipt.nextBestQuestions)),
    section('First Tiny Taste Test', firstTest),
    section('Assistant Summary', `<p>${escapeHtml(receipt.assistantSummary || 'No final summary recorded.')}</p>`),
    receipt.shareCard
      ? section('Safe To Share', [
          `<p class="share-fact"><strong>${escapeHtml(receipt.shareCard.dishName)}</strong> — ${escapeHtml(receipt.shareCard.fact)}</p>`,
          `<p class="empty">Verified source · doi:${escapeHtml(receipt.shareCard.doi)}</p>`,
          '<p class="share-note">Public food science only — your private memory stays on this page.</p>',
          '<button type="button" id="share-science-btn">Share the Science</button>',
        ].join(''))
      : '',
  ].join('');

  const shareBtn = root.querySelector('#share-science-btn');
  if (shareBtn) {
    shareBtn.addEventListener('click', async () => {
      const card = receipt.shareCard;
      const title = `${card.dishName} — verified food science`;
      const text = [
        `${card.dishName} — the food science, verified`,
        '',
        card.fact,
        card.cueGoal ? `\nTry it: ${card.cueGoal}` : '',
        `\nVerified source: doi:${card.doi}`,
        '\nRecovered with Achiote → achiote.kyanitelabs.tech',
      ].filter((line) => line !== '').join('\n');
      try {
        if (navigator.share) {
          await navigator.share({ title, text, url: window.location.origin });
        } else {
          await navigator.clipboard.writeText(`${text}\n${window.location.origin}`);
          shareBtn.textContent = 'Science copied';
          setTimeout(() => { shareBtn.textContent = 'Share the Science'; }, 2000);
        }
      } catch {
        // dismissed — not an error
      }
    });
  }
}
