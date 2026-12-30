(function () {
  const STORAGE_KEY = 'cartcompare_india_v1';

  const state = {
    pincode: '560034',
    pincodeInfo: null,
    platforms: [],
    mode: 'demo',
    provider: 'tinyfetch',
    warnings: [],
    note: '',
    items: [], // { id, name, unit, category, mrp, quantity, quotes: { [pid]: { price, inStock, source } } }
    overrides: {}, // { `${pincode}:${itemId}:${platformId}`: { price, inStock } }
    feeOverrides: {}, // { [platformId]: { baseDeliveryFee, freeDeliveryMin, handlingFee } }
    selectedStrategy: 'split2' // 'single' | 'split2' | 'splitAll'
  };

  const els = {};

  function $(id) {
    return document.getElementById(id);
  }

  function showToast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => t.classList.remove('show'), 2400);
  }

  function formatINR(val) {
    if (val === null || val === undefined || Number.isNaN(val)) return '—';
    return '₹' + Math.round(val).toLocaleString('en-IN');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function loadPersisted() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved) {
        if (saved.pincode) state.pincode = saved.pincode;
        if (saved.overrides) state.overrides = saved.overrides;
        if (saved.feeOverrides) state.feeOverrides = saved.feeOverrides;
        if (saved.selectedStrategy) state.selectedStrategy = saved.selectedStrategy;
        if (Array.isArray(saved.cart) && saved.cart.length) {
          state.items = saved.cart;
          return;
        }
      }
    } catch {
      // Ignore corrupt localStorage
    }
    state.items = window.DEFAULT_CART.map((c) => {
      const cat = window.CATALOG.find((x) => x.id === c.id);
      return cat ? { ...cat, quantity: c.quantity, quotes: {} } : null;
    }).filter(Boolean);
  }

  function savePersisted() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        pincode: state.pincode,
        overrides: state.overrides,
        feeOverrides: state.feeOverrides,
        selectedStrategy: state.selectedStrategy,
        cart: state.items.map(({ id, name, unit, category, mrp, quantity }) => ({ id, name, unit, category, mrp, quantity }))
      }));
    } catch {
      // ignore storage quota errors
    }
  }

  function getFeeConfig(platform) {
    const ov = state.feeOverrides[platform.id] || {};
    return {
      baseDeliveryFee: ov.baseDeliveryFee !== undefined ? Number(ov.baseDeliveryFee) : platform.baseDeliveryFee,
      freeDeliveryMin: ov.freeDeliveryMin !== undefined ? Number(ov.freeDeliveryMin) : platform.freeDeliveryMin,
      handlingFee: ov.handlingFee !== undefined ? Number(ov.handlingFee) : platform.handlingFee,
      smallCartFee: platform.smallCartFee || 0,
      smallCartThreshold: platform.smallCartThreshold || 0
    };
  }

  function calcPlatformFees(platform, subtotal) {
    if (subtotal <= 0) return { delivery: 0, handling: 0, smallCart: 0, totalFees: 0 };
    const cfg = getFeeConfig(platform);
    const delivery = subtotal >= cfg.freeDeliveryMin ? 0 : cfg.baseDeliveryFee;
    const handling = cfg.handlingFee;
    const smallCart = cfg.smallCartThreshold > 0 && subtotal < cfg.smallCartThreshold ? cfg.smallCartFee : 0;
    return { delivery, handling, smallCart, totalFees: delivery + handling + smallCart };
  }

  function getEffectiveQuote(item, platformId) {
    const key = `${state.pincode}:${item.id}:${platformId}`;
    if (state.overrides[key]) {
      return { ...state.overrides[key], isManual: true };
    }
    const q = (item.quotes && item.quotes[platformId]) || { price: null, inStock: false };
    return { ...q, isManual: false };
  }

  function evaluateAssignment(assignment, items) {
    const buckets = {};
    let covered = 0;
    let missingCount = 0;

    items.forEach((item, idx) => {
      const pid = assignment[idx];
      if (!pid) {
        missingCount++;
        return;
      }
      const q = getEffectiveQuote(item, pid);
      if (!q.inStock || q.price === null) {
        missingCount++;
        return;
      }
      covered++;
      if (!buckets[pid]) buckets[pid] = { subtotal: 0, items: [] };
      const lineTotal = q.price * item.quantity;
      buckets[pid].subtotal += lineTotal;
      buckets[pid].items.push({ item, unitPrice: q.price, lineTotal });
    });

    let itemsTotal = 0;
    let feesTotal = 0;
    const storeBreakdown = [];

    for (const p of state.platforms) {
      const b = buckets[p.id];
      if (!b || b.items.length === 0) continue;
      const fees = calcPlatformFees(p, b.subtotal);
      itemsTotal += b.subtotal;
      feesTotal += fees.totalFees;
      storeBreakdown.push({
        platform: p,
        subtotal: b.subtotal,
        fees,
        storeTotal: b.subtotal + fees.totalFees,
        items: b.items
      });
    }

    return {
      covered,
      missingCount,
      itemsTotal,
      feesTotal,
      grandTotal: itemsTotal + feesTotal,
      storeCount: storeBreakdown.length,
      storeBreakdown,
      assignment: assignment.slice()
    };
  }

  function optimizeForSubset(subsetIds, items) {
    const subsetSet = new Set(subsetIds);
    // Initial greedy per-item min assignment within subset
    const assignment = items.map((item) => {
      let bestPid = null;
      let bestPrice = Infinity;
      for (const pid of subsetIds) {
        const q = getEffectiveQuote(item, pid);
        if (q.inStock && q.price !== null && q.price < bestPrice) {
          bestPrice = q.price;
          bestPid = pid;
        }
      }
      return bestPid;
    });

    let current = evaluateAssignment(assignment, items);

    // Threshold-aware improvement pass: check moving any single item to another platform in subset
    // or consolidating an entire small bucket onto another platform to dodge delivery/handling fees.
    let improved = true;
    let guard = 0;
    while (improved && guard < 6) {
      improved = false;
      guard++;

      // Single-item moves
      for (let i = 0; i < items.length; i++) {
        const origPid = assignment[i];
        if (!origPid) continue;
        for (const candPid of subsetIds) {
          if (candPid === origPid) continue;
          const q = getEffectiveQuote(items[i], candPid);
          if (!q.inStock || q.price === null) continue;
          assignment[i] = candPid;
          const trial = evaluateAssignment(assignment, items);
          if (
            trial.covered > current.covered ||
            (trial.covered === current.covered && trial.grandTotal < current.grandTotal)
          ) {
            current = trial;
            improved = true;
            break;
          } else {
            assignment[i] = origPid;
          }
        }
      }

      // Drop-a-store consolidation check (if fees outweigh small item price savings)
      const activePids = [...new Set(assignment.filter(Boolean))];
      if (activePids.length > 1) {
        for (const dropPid of activePids) {
          const remaining = activePids.filter((id) => id !== dropPid && subsetSet.has(id));
          const trialAssign = assignment.map((pid, idx) => {
            if (pid !== dropPid) return pid;
            let bestPid = pid;
            let bestPrice = Infinity;
            for (const rp of remaining) {
              const q = getEffectiveQuote(items[idx], rp);
              if (q.inStock && q.price !== null && q.price < bestPrice) {
                bestPrice = q.price;
                bestPid = rp;
              }
            }
            return bestPid;
          });
          const trial = evaluateAssignment(trialAssign, items);
          if (
            trial.covered === current.covered &&
            trial.grandTotal <= current.grandTotal &&
            trial.storeCount < current.storeCount
          ) {
            for (let i = 0; i < assignment.length; i++) assignment[i] = trialAssign[i];
            current = trial;
            improved = true;
            break;
          }
        }
      }
    }

    return current;
  }

  function isBetter(cand, best) {
    if (!best) return true;
    if (cand.covered !== best.covered) return cand.covered > best.covered;
    if (cand.grandTotal !== best.grandTotal) return cand.grandTotal < best.grandTotal;
    return cand.storeCount < best.storeCount;
  }

  function computeStrategies() {
    const items = state.items;
    const pids = state.platforms.map((p) => p.id);
    if (!items.length || !pids.length) return null;

    let bestSingle = null;
    let worstSingle = null;
    let bestSplit2 = null;
    let bestSplitAll = null;

    const totalMasks = 1 << pids.length;
    for (let mask = 1; mask < totalMasks; mask++) {
      const subset = [];
      for (let b = 0; b < pids.length; b++) {
        if (mask & (1 << b)) subset.push(pids[b]);
      }
      const res = optimizeForSubset(subset, items);
      if (subset.length === 1) {
        if (isBetter(res, bestSingle)) bestSingle = res;
        if (!worstSingle || (res.covered === worstSingle.covered && res.grandTotal > worstSingle.grandTotal) || (res.covered > 0 && worstSingle.covered === 0)) {
          worstSingle = res;
        }
      }
      if (subset.length <= 2 && isBetter(res, bestSplit2)) {
        bestSplit2 = res;
      }
      if (isBetter(res, bestSplitAll)) {
        bestSplitAll = res;
      }
    }

    const totalMrp = items.reduce((acc, it) => acc + (Number(it.mrp) || 0) * it.quantity, 0);

    // Also compute single-store column totals
    const columnTotals = {};
    for (const p of state.platforms) {
      columnTotals[p.id] = optimizeForSubset([p.id], items);
    }

    return { bestSingle, worstSingle, bestSplit2, bestSplitAll, totalMrp, columnTotals };
  }

  async function fetchComparison(pin, providerOverride) {
    const cleanPin = String(pin || '').trim();
    if (!/^[1-9]\d{5}$/.test(cleanPin)) {
      showToast('Enter a valid 6-digit Indian pincode (e.g. 560034)');
      return;
    }
    const activeProv = providerOverride || state.provider;
    state.pincode = cleanPin;
    els.pincodeInput.value = cleanPin;
    els.fetchBtn.disabled = true;
    els.fetchBtn.textContent = activeProv === 'demo' ? 'Loading…' : 'Fetching…';
    if (activeProv !== 'demo') {
      const nb = $('noticeBanner');
      if (nb) {
        nb.className = 'notice';
        nb.innerHTML = `<div><strong>Fetching live prices for ${escapeHtml(cleanPin)} via ${escapeHtml(activeProv)}…</strong> ${activeProv === 'tinyfish' ? 'Browser agents can take 60–120s.' : 'Usually takes 4–10s.'}</div>`;
      }
    }

    try {
      const res = await fetch('/api/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pincode: cleanPin,
          provider: activeProv,
          items: state.items.map(({ id, name, unit, category, mrp, quantity }) => ({ id, name, unit, category, mrp, quantity }))
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to fetch prices');

      state.pincodeInfo = data.pincode;
      state.platforms = data.platforms;
      state.mode = data.mode;
      state.note = data.note || '';
      state.warnings = Array.isArray(data.warnings) ? data.warnings : [];

      // Merge quotes back into state.items
      const quoteMap = new Map(data.items.map((it) => [it.id, it]));
      state.items = state.items.map((it) => {
        const matched = quoteMap.get(it.id);
        return matched ? { ...it, quotes: matched.quotes || {}, mrp: matched.mrp || it.mrp } : it;
      });

      savePersisted();
      render();
    } catch (err) {
      showToast(err.message);
    } finally {
      els.fetchBtn.disabled = false;
      els.fetchBtn.textContent = 'Compare Prices';
    }
  }

  function renderNotice() {
    const banner = $('noticeBanner');
    const warnHtml = state.warnings.length
      ? `<div style="margin-top:4px;opacity:0.9">${escapeHtml(state.warnings.slice(0, 3).join(' · '))}</div>`
      : '';
    if (state.mode === 'live') {
      banner.className = 'notice notice-live';
      banner.innerHTML = `<div><strong>Live Prices Fetched</strong> — ${escapeHtml(state.note)} Click any cell to override manually.${warnHtml}</div>`;
    } else {
      banner.className = 'notice';
      banner.innerHTML = `<div><strong>Reference / Demo Prices for ${escapeHtml(state.pincode)}</strong> — ${escapeHtml(state.note || 'Configure TINYFISH_API_KEY or FIRECRAWL_API_KEY for live scraping.')} Click any cell to enter a live price manually.${warnHtml}</div>`;
    }
  }

  function renderLocationStrip() {
    const info = state.pincodeInfo;
    if (info) {
      const servedCount = info.serviceability.filter((s) => s.available).length;
      $('locationMeta').innerHTML = `
        <span><strong>${escapeHtml(info.area)}, ${escapeHtml(info.city)}</strong> <span class="mono">(${escapeHtml(info.pincode)})</span></span>
        <span>•</span>
        <span>${servedCount}/${state.platforms.length} apps delivering</span>
      `;
    }
    $('quickPins').innerHTML = window.QUICK_PINCODES.map((qp) => `
      <button class="chip ${qp.pin === state.pincode ? 'active' : ''}" data-pin="${qp.pin}">${escapeHtml(qp.label)} · ${qp.pin}</button>
    `).join('');
  }

  function renderStrategies(analysis) {
    const grid = $('strategyGrid');
    if (!analysis) {
      grid.innerHTML = '';
      return;
    }
    const { bestSingle, worstSingle, bestSplit2, bestSplitAll, totalMrp } = analysis;
    const singleNames = bestSingle ? bestSingle.storeBreakdown.map((s) => s.platform.shortName).join(', ') : '—';
    const split2Names = bestSplit2 ? bestSplit2.storeBreakdown.map((s) => s.platform.shortName).join(' + ') : '—';
    const splitAllNames = bestSplitAll ? bestSplitAll.storeBreakdown.map((s) => s.platform.shortName).join(' + ') : '—';

    const saveVsWorst = (plan) => (worstSingle && plan && worstSingle.grandTotal > plan.grandTotal)
      ? worstSingle.grandTotal - plan.grandTotal
      : 0;

    const cards = [
      {
        key: 'single',
        title: 'Best Single App',
        plan: bestSingle,
        desc: `Order everything in one go on <strong>${escapeHtml(singleNames)}</strong>.`,
        extra: `Fees: ${formatINR(bestSingle?.feesTotal || 0)}`,
        saveLabel: saveVsWorst(bestSingle) > 0 ? `Saves ${formatINR(saveVsWorst(bestSingle))} vs worst` : 'Lowest 1-app'
      },
      {
        key: 'split2',
        title: 'Smart 2-App Split (Recommended)',
        plan: bestSplit2,
        desc: `Split across <strong>${escapeHtml(split2Names)}</strong> after accounting for delivery &amp; handling fees.`,
        extra: bestSingle && bestSplit2 && bestSplit2.grandTotal < bestSingle.grandTotal
          ? `Extra ${formatINR(bestSingle.grandTotal - bestSplit2.grandTotal)} off vs 1-app`
          : `Fees: ${formatINR(bestSplit2?.feesTotal || 0)}`,
        saveLabel: totalMrp > (bestSplit2?.grandTotal || 0) ? `Saves ${formatINR(totalMrp - bestSplit2.grandTotal)} vs MRP` : 'Optimal 2-app'
      },
      {
        key: 'splitAll',
        title: 'Absolute Lowest (Up to 5 Apps)',
        plan: bestSplitAll,
        desc: `Mathematically cheapest split: <strong>${escapeHtml(splitAllNames)}</strong>.`,
        extra: `${bestSplitAll?.storeCount || 0} order(s) · Fees: ${formatINR(bestSplitAll?.feesTotal || 0)}`,
        saveLabel: bestSingle && bestSplitAll && bestSplitAll.grandTotal < bestSingle.grandTotal
          ? `−${formatINR(bestSingle.grandTotal - bestSplitAll.grandTotal)} vs 1-app`
          : 'Matches best'
      }
    ];

    grid.innerHTML = cards.map((c) => `
      <button type="button" class="strategy-card ${state.selectedStrategy === c.key ? 'selected' : ''}" data-strategy="${c.key}">
        <div class="strategy-top">
          <span class="strategy-title">${c.title}</span>
          <span class="save-tag">${c.saveLabel}</span>
        </div>
        <div class="strategy-total mono">${formatINR(c.plan?.grandTotal || 0)}</div>
        <div class="strategy-desc">${c.desc}</div>
        <div class="strategy-meta">
          <span>${c.plan?.covered || 0}/${state.items.length} items in stock</span>
          <span>${c.extra}</span>
        </div>
      </button>
    `).join('');
  }

  function renderPlan(analysis) {
    const container = $('planGrid');
    if (!analysis || !state.items.length) {
      container.innerHTML = `<div class="empty-state">Add items to your basket to see the optimal store-by-store plan.</div>`;
      return;
    }

    const plan = state.selectedStrategy === 'single'
      ? analysis.bestSingle
      : state.selectedStrategy === 'splitAll'
        ? analysis.bestSplitAll
        : analysis.bestSplit2;

    const svcMap = new Map((state.pincodeInfo?.serviceability || []).map((s) => [s.platformId, s]));

    $('planSub').textContent = `${plan.storeCount} order(s) · Total payable ${formatINR(plan.grandTotal)} (includes ${formatINR(plan.feesTotal)} in delivery & handling fees)`;

    container.innerHTML = plan.storeBreakdown.map((store) => {
      const p = store.platform;
      const svc = svcMap.get(p.id);
      const copyText = store.items.map((x) => `${x.item.name} (${x.item.unit}) x${x.item.quantity} — ${formatINR(x.lineTotal)}`).join('\n');
      return `
        <div class="store-card">
          <div class="store-head">
            <div class="store-name-row">
              <span class="store-dot" style="background:${p.accent}"></span>
              <strong>${escapeHtml(p.name)}</strong>
            </div>
            <span class="store-eta">${escapeHtml(svc?.etaLabel || p.baseEta)}</span>
          </div>
          <ul class="store-items">
            ${store.items.map((x) => `
              <li>
                <span>${escapeHtml(x.item.name)} <span style="color:var(--ink-muted)">(${escapeHtml(x.item.unit)} × ${x.item.quantity})</span></span>
                <span class="mono" style="font-weight:600">${formatINR(x.lineTotal)}</span>
              </li>
            `).join('')}
          </ul>
          <div class="store-footer">
            <div style="display:flex;justify-content:space-between">
              <span>Item subtotal</span>
              <span class="mono">${formatINR(store.subtotal)}</span>
            </div>
            <div style="display:flex;justify-content:space-between">
              <span>Delivery + Handling</span>
              <span class="mono">${store.fees.totalFees === 0 ? 'FREE' : formatINR(store.fees.totalFees)}</span>
            </div>
            <div class="store-total-line">
              <span>Pay on ${escapeHtml(p.shortName)}</span>
              <span class="mono">${formatINR(store.storeTotal)}</span>
            </div>
            <div style="display:flex;gap:8px;margin-top:6px">
              <button type="button" class="btn btn-secondary btn-sm" style="flex:1" data-copy-list="${escapeHtml(p.name)}" data-copy-body="${escapeHtml(copyText)}">Copy List</button>
              <a class="btn btn-secondary btn-sm" href="${p.searchUrl}${encodeURIComponent(store.items[0]?.item.name || '')}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">Open ${escapeHtml(p.shortName)}</a>
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderTable(analysis) {
    const thead = $('compareHead');
    const tbody = $('compareBody');
    const tfoot = $('compareFoot');

    if (!state.platforms.length) return;

    const svcMap = new Map((state.pincodeInfo?.serviceability || []).map((s) => [s.platformId, s]));
    const activePlan = analysis
      ? (state.selectedStrategy === 'single' ? analysis.bestSingle : state.selectedStrategy === 'splitAll' ? analysis.bestSplitAll : analysis.bestSplit2)
      : null;

    thead.innerHTML = `
      <tr>
        <th style="min-width:230px">Item &amp; Quantity</th>
        ${state.platforms.map((p) => {
          const svc = svcMap.get(p.id);
          const cfg = getFeeConfig(p);
          return `
            <th style="min-width:140px">
              <div class="th-store">
                <div class="th-store-name">
                  <span class="store-dot" style="background:${p.accent}"></span>
                  <span>${escapeHtml(p.shortName)}</span>
                </div>
                <span class="th-store-sub">${escapeHtml(svc?.etaLabel || p.baseEta)} · Free ≥ ${formatINR(cfg.freeDeliveryMin)}</span>
              </div>
            </th>
          `;
        }).join('')}
      </tr>
    `;

    if (!state.items.length) {
      tbody.innerHTML = `<tr><td colspan="${state.platforms.length + 1}" class="empty-state">Your shopping list is empty. Add items above or paste a list.</td></tr>`;
      tfoot.innerHTML = '';
      return;
    }

    tbody.innerHTML = state.items.map((item, rowIdx) => {
      // Find lowest available unit price on this line
      let minPrice = Infinity;
      state.platforms.forEach((p) => {
        const q = getEffectiveQuote(item, p.id);
        if (q.inStock && q.price !== null && q.price < minPrice) minPrice = q.price;
      });
      const pickedPid = activePlan ? activePlan.assignment[rowIdx] : null;

      return `
        <tr>
          <td>
            <div class="item-cell-title">${escapeHtml(item.name)}</div>
            <div class="item-cell-sub">
              <span>${escapeHtml(item.unit)} · MRP ${formatINR(item.mrp)}</span>
              <span class="qty-control">
                <button type="button" data-qty-delta="-1" data-idx="${rowIdx}" aria-label="Decrease quantity">−</button>
                <span class="mono">${item.quantity}</span>
                <button type="button" data-qty-delta="1" data-idx="${rowIdx}" aria-label="Increase quantity">+</button>
              </span>
              <button type="button" class="btn-ghost" style="padding:2px 6px;font-size:11px;color:var(--danger)" data-remove="${rowIdx}">Remove</button>
            </div>
          </td>
          ${state.platforms.map((p) => {
            const q = getEffectiveQuote(item, p.id);
            const isBest = q.inStock && q.price !== null && q.price === minPrice;
            const isPicked = pickedPid === p.id;
            const searchHref = `${p.searchUrl}${encodeURIComponent(item.name)}`;
            if (!q.inStock || q.price === null) {
              return `
                <td>
                  <div class="price-cell" data-edit-item="${rowIdx}" data-edit-platform="${p.id}" title="Click to enter a live price">
                    <span class="oos-label">Out / N/A</span>
                    <div class="price-sub">
                      <span>Edit</span>
                      <a class="search-link" href="${searchHref}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Search ↗</a>
                    </div>
                  </div>
                </td>
              `;
            }
            const lineTotal = q.price * item.quantity;
            const pctOff = item.mrp > q.price ? Math.round(((item.mrp - q.price) / item.mrp) * 100) : 0;
            return `
              <td>
                <div class="price-cell ${isBest ? 'is-best' : ''} ${isPicked ? 'is-picked' : ''}" data-edit-item="${rowIdx}" data-edit-platform="${p.id}" title="Click to override with live price">
                  <div class="price-main mono">
                    <span>${formatINR(lineTotal)}</span>
                    ${isBest ? `<span class="best-badge">Low</span>` : ''}
                    ${q.isManual ? `<span style="font-size:10px;color:var(--amber);font-weight:700">Edit</span>` : (q.source && q.source !== 'demo' ? `<span style="font-size:10px;color:var(--emerald);font-weight:700">LIVE</span>` : '')}
                  </div>
                  <div class="price-sub">
                    <span>${item.quantity > 1 ? `${formatINR(q.price)} ea · ` : ''}${pctOff > 0 ? `${pctOff}% off` : 'MRP'}</span>
                    <a class="search-link" href="${searchHref}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()">Check ↗</a>
                  </div>
                </div>
              </td>
            `;
          }).join('')}
        </tr>
      `;
    }).join('');

    // Footer totals row
    if (!analysis) {
      tfoot.innerHTML = '';
      return;
    }

    const bestSingleId = analysis.bestSingle?.storeBreakdown[0]?.platform.id;

    tfoot.innerHTML = `
      <tr class="total-row">
        <td><strong>Item Subtotal</strong> <span style="font-size:11px;color:var(--ink-muted)">(MRP ${formatINR(analysis.totalMrp)})</span></td>
        ${state.platforms.map((p) => {
          const c = analysis.columnTotals[p.id];
          return `<td class="mono">${formatINR(c.itemsTotal)}${c.missingCount ? `<div style="font-size:11px;color:var(--danger)">${c.missingCount} OOS</div>` : ''}</td>`;
        }).join('')}
      </tr>
      <tr class="total-row">
        <td><strong>Delivery + Handling + Small Cart</strong></td>
        ${state.platforms.map((p) => {
          const c = analysis.columnTotals[p.id];
          return `<td class="mono">${c.feesTotal === 0 ? '<span style="color:var(--emerald)">FREE</span>' : formatINR(c.feesTotal)}</td>`;
        }).join('')}
      </tr>
      <tr class="grand-row">
        <td>Total Payable (if single app)</td>
        ${state.platforms.map((p) => {
          const c = analysis.columnTotals[p.id];
          const isWin = p.id === bestSingleId;
          return `<td class="mono ${isWin ? 'grand-winner' : ''}">${formatINR(c.grandTotal)}${isWin ? ' ★' : ''}</td>`;
        }).join('')}
      </tr>
    `;
  }

  function render() {
    const analysis = computeStrategies();
    renderNotice();
    renderLocationStrip();
    renderStrategies(analysis);
    renderPlan(analysis);
    renderTable(analysis);
  }

  function addItemFromCatalog(cat, qty = 1) {
    const existing = state.items.find((x) => x.id === cat.id);
    if (existing) {
      existing.quantity += qty;
    } else {
      state.items.push({ ...cat, quantity: qty, quotes: {} });
    }
    fetchComparison(state.pincode);
    showToast(`Added ${cat.name}`);
  }

  function addCustomItem(rawName, unit = '1 pc', mrp = 100, qty = 1) {
    const name = rawName.trim();
    if (!name) return;
    const slug = 'custom-' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32) + '-' + Date.now().toString(36).slice(-3);
    state.items.push({
      id: slug,
      name,
      unit,
      category: 'Custom',
      mrp: Math.max(10, Number(mrp) || 100),
      quantity: Math.max(1, Number(qty) || 1),
      quotes: {}
    });
    fetchComparison(state.pincode);
    showToast(`Added "${name}"`);
  }

  function matchCatalogItem(query) {
    const q = query.toLowerCase().trim();
    if (!q) return null;
    // Exact alias/name match first
    let found = window.CATALOG.find((it) =>
      it.name.toLowerCase().includes(q) || (it.aliases || []).some((a) => q.includes(a) || a.includes(q))
    );
    if (found) return found;
    // Token score match
    const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
    let best = null;
    let bestScore = 0;
    for (const it of window.CATALOG) {
      const hay = (it.name + ' ' + it.unit + ' ' + (it.aliases || []).join(' ')).toLowerCase();
      const score = tokens.reduce((acc, tk) => acc + (hay.includes(tk) ? 1 : 0), 0);
      if (score > bestScore) {
        bestScore = score;
        best = it;
      }
    }
    return bestScore > 0 ? best : null;
  }

  function parseBulkList(text) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let added = 0;
    for (const line of lines) {
      // Strip bullet markers
      const cleaned = line.replace(/^[-*•\d.)]+\s*/, '');
      let qty = 1;
      let query = cleaned;
      const qtyMatch = cleaned.match(/(?:\bx\s*(\d+)|\s+(\d+)\s*(?:pcs?|packs?|nos?)?)$/i);
      if (qtyMatch) {
        const parsedQty = Number(qtyMatch[1] || qtyMatch[2]);
        if (parsedQty >= 1 && parsedQty <= 20) {
          qty = parsedQty;
          query = cleaned.slice(0, qtyMatch.index).trim();
        }
      }
      const matched = matchCatalogItem(query);
      if (matched) {
        const existing = state.items.find((x) => x.id === matched.id);
        if (existing) existing.quantity += qty;
        else state.items.push({ ...matched, quantity: qty, quotes: {} });
      } else {
        state.items.push({
          id: 'custom-' + Math.random().toString(36).slice(2, 8),
          name: query,
          unit: '1 unit',
          category: 'Custom',
          mrp: 100,
          quantity: qty,
          quotes: {}
        });
      }
      added++;
    }
    if (added > 0) {
      fetchComparison(state.pincode);
      showToast(`Parsed & added ${added} item(s)`);
    }
  }

  function openPriceEditor(rowIdx, platformId) {
    const item = state.items[rowIdx];
    const p = state.platforms.find((x) => x.id === platformId);
    if (!item || !p) return;
    const q = getEffectiveQuote(item, platformId);

    $('editModalTitle').textContent = `Edit ${p.name} Price`;
    $('editModalItem').textContent = `${item.name} (${item.unit}) — MRP ${formatINR(item.mrp)} · PIN ${state.pincode}`;
    $('editPriceInput').value = q.inStock && q.price !== null ? q.price : '';
    $('editOosCheckbox').checked = !q.inStock;
    $('editModal').dataset.rowIdx = String(rowIdx);
    $('editModal').dataset.platformId = platformId;
    $('editModal').classList.add('open');
  }

  function openFeeModal() {
    $('feeRows').innerHTML = state.platforms.map((p) => {
      const cfg = getFeeConfig(p);
      return `
        <div class="fee-row" data-fee-pid="${p.id}">
          <div style="display:flex;align-items:center;gap:6px">
            <span class="store-dot" style="background:${p.accent}"></span>
            <strong>${escapeHtml(p.shortName)}</strong>
          </div>
          <label>Delivery (₹)
            <input type="number" min="0" class="input" data-field="baseDeliveryFee" value="${cfg.baseDeliveryFee}" style="padding:5px 8px">
          </label>
          <label>Free Above (₹)
            <input type="number" min="0" class="input" data-field="freeDeliveryMin" value="${cfg.freeDeliveryMin}" style="padding:5px 8px">
          </label>
          <label>Handling (₹)
            <input type="number" min="0" class="input" data-field="handlingFee" value="${cfg.handlingFee}" style="padding:5px 8px">
          </label>
        </div>
      `;
    }).join('');
    $('feeModal').classList.add('open');
  }

  function exportCsv() {
    const headers = ['Item', 'Unit', 'Qty', 'MRP', ...state.platforms.map((p) => `${p.shortName} (Unit)`), 'Lowest App', 'Lowest Unit Price'];
    const rows = state.items.map((item) => {
      let bestP = '—';
      let bestV = Infinity;
      const pCols = state.platforms.map((p) => {
        const q = getEffectiveQuote(item, p.id);
        if (!q.inStock || q.price === null) return 'OOS';
        if (q.price < bestV) {
          bestV = q.price;
          bestP = p.shortName;
        }
        return q.price;
      });
      return [item.name, item.unit, item.quantity, item.mrp, ...pCols, bestP, bestV === Infinity ? '—' : bestV]
        .map((cell) => `"${String(cell).replace(/"/g, '""')}"`)
        .join(',');
    });
    const csv = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `cartcompare-${state.pincode}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('Exported CSV');
  }

  function bindEvents() {
    els.pincodeInput = $('pincodeInput');
    els.fetchBtn = $('fetchBtn');
    els.providerSelect = $('providerSelect');

    els.pincodeInput.value = state.pincode;
    if (els.providerSelect) {
      els.providerSelect.value = state.provider;
      els.providerSelect.addEventListener('change', () => {
        state.provider = els.providerSelect.value;
        fetchComparison(els.pincodeInput.value);
      });
    }

    $('pincodeForm').addEventListener('submit', (e) => {
      e.preventDefault();
      fetchComparison(els.pincodeInput.value);
    });

    $('quickPins').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-pin]');
      if (btn) fetchComparison(btn.dataset.pin);
    });

    $('strategyGrid').addEventListener('click', (e) => {
      const card = e.target.closest('[data-strategy]');
      if (!card) return;
      state.selectedStrategy = card.dataset.strategy;
      savePersisted();
      render();
    });

    $('planGrid').addEventListener('click', (e) => {
      const copyBtn = e.target.closest('[data-copy-list]');
      if (!copyBtn) return;
      const text = `${copyBtn.dataset.copyList} (${state.pincode}):\n${copyBtn.dataset.copyBody}`;
      navigator.clipboard?.writeText(text).then(
        () => showToast(`Copied ${copyBtn.dataset.copyList} list`),
        () => showToast('Copy failed — select text manually')
      );
    });

    // Item search autocomplete
    const searchInput = $('itemSearch');
    const suggestions = $('suggestions');
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      if (!q) {
        suggestions.classList.remove('open');
        return;
      }
      const matches = window.CATALOG.filter((it) =>
        it.name.toLowerCase().includes(q) || (it.aliases || []).some((a) => a.includes(q))
      ).slice(0, 8);
      let html = matches.map((it) => `
        <button type="button" class="suggestion-item" data-add-id="${it.id}">
          <span><strong>${escapeHtml(it.name)}</strong> <span class="suggestion-meta">(${escapeHtml(it.unit)})</span></span>
          <span class="suggestion-meta mono">MRP ${formatINR(it.mrp)}</span>
        </button>
      `).join('');
      html += `
        <button type="button" class="suggestion-item" data-add-custom="${escapeHtml(searchInput.value.trim())}">
          <span>+ Add custom item: <strong>"${escapeHtml(searchInput.value.trim())}"</strong></span>
          <span class="suggestion-meta">Editable price</span>
        </button>
      `;
      suggestions.innerHTML = html;
      suggestions.classList.add('open');
    });

    suggestions.addEventListener('click', (e) => {
      const addBtn = e.target.closest('[data-add-id]');
      const customBtn = e.target.closest('[data-add-custom]');
      if (addBtn) {
        const cat = window.CATALOG.find((x) => x.id === addBtn.dataset.addId);
        if (cat) addItemFromCatalog(cat);
      } else if (customBtn) {
        addCustomItem(customBtn.dataset.addCustom);
      }
      searchInput.value = '';
      suggestions.classList.remove('open');
    });

    $('addSearchBtn').addEventListener('click', () => {
      const q = searchInput.value.trim();
      if (!q) return;
      const matched = matchCatalogItem(q);
      if (matched) addItemFromCatalog(matched);
      else addCustomItem(q);
      searchInput.value = '';
      suggestions.classList.remove('open');
    });

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('addSearchBtn').click();
      }
    });

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.search-wrap')) suggestions.classList.remove('open');
    });

    // Table delegation
    $('compareBody').addEventListener('click', (e) => {
      const qtyBtn = e.target.closest('[data-qty-delta]');
      if (qtyBtn) {
        const idx = Number(qtyBtn.dataset.idx);
        const delta = Number(qtyBtn.dataset.qtyDelta);
        state.items[idx].quantity = Math.max(1, state.items[idx].quantity + delta);
        savePersisted();
        render();
        return;
      }
      const rmBtn = e.target.closest('[data-remove]');
      if (rmBtn) {
        const idx = Number(rmBtn.dataset.remove);
        state.items.splice(idx, 1);
        savePersisted();
        render();
        return;
      }
      const cell = e.target.closest('[data-edit-item]');
      if (cell) {
        openPriceEditor(Number(cell.dataset.editItem), cell.dataset.editPlatform);
      }
    });

    // Bulk modal
    $('openBulkBtn').addEventListener('click', () => $('bulkModal').classList.add('open'));
    $('closeBulkBtn').addEventListener('click', () => $('bulkModal').classList.remove('open'));
    $('parseBulkBtn').addEventListener('click', () => {
      parseBulkList($('bulkTextarea').value);
      $('bulkTextarea').value = '';
      $('bulkModal').classList.remove('open');
    });

    // Edit price modal
    $('closeEditBtn').addEventListener('click', () => $('editModal').classList.remove('open'));
    $('saveEditBtn').addEventListener('click', () => {
      const modal = $('editModal');
      const idx = Number(modal.dataset.rowIdx);
      const pid = modal.dataset.platformId;
      const item = state.items[idx];
      if (!item) return;
      const key = `${state.pincode}:${item.id}:${pid}`;
      const isOos = $('editOosCheckbox').checked;
      const val = Number($('editPriceInput').value);
      if (isOos) {
        state.overrides[key] = { price: null, inStock: false };
      } else if (val > 0) {
        state.overrides[key] = { price: Math.round(val), inStock: true };
      }
      savePersisted();
      modal.classList.remove('open');
      render();
      showToast('Updated live price override');
    });
    $('clearEditBtn').addEventListener('click', () => {
      const modal = $('editModal');
      const idx = Number(modal.dataset.rowIdx);
      const pid = modal.dataset.platformId;
      const item = state.items[idx];
      if (item) {
        delete state.overrides[`${state.pincode}:${item.id}:${pid}`];
        savePersisted();
        render();
      }
      modal.classList.remove('open');
      showToast('Reset to reference price');
    });

    // Fee settings modal
    $('openFeeBtn').addEventListener('click', openFeeModal);
    $('closeFeeBtn').addEventListener('click', () => $('feeModal').classList.remove('open'));
    $('saveFeeBtn').addEventListener('click', () => {
      document.querySelectorAll('[data-fee-pid]').forEach((row) => {
        const pid = row.dataset.feePid;
        state.feeOverrides[pid] = {
          baseDeliveryFee: Number(row.querySelector('[data-field="baseDeliveryFee"]').value) || 0,
          freeDeliveryMin: Number(row.querySelector('[data-field="freeDeliveryMin"]').value) || 0,
          handlingFee: Number(row.querySelector('[data-field="handlingFee"]').value) || 0
        };
      });
      savePersisted();
      $('feeModal').classList.remove('open');
      render();
      showToast('Updated delivery & handling fees');
    });

    $('exportCsvBtn').addEventListener('click', exportCsv);
    $('clearOverridesBtn').addEventListener('click', () => {
      state.overrides = {};
      savePersisted();
      render();
      showToast('Cleared manual price edits');
    });

    // Close modals on backdrop click
    document.querySelectorAll('.backdrop').forEach((bd) => {
      bd.addEventListener('click', (e) => {
        if (e.target === bd) bd.classList.remove('open');
      });
    });
  }

  loadPersisted();
  bindEvents();
  fetchComparison(state.pincode, 'demo');
})();
