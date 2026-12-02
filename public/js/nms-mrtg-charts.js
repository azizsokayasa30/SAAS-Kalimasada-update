(function () {
  var CHART_SRC = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.6/dist/chart.umd.min.js';

  function loadChart() {
    if (window.Chart) return Promise.resolve(window.Chart);
    if (window.__nmsChartLoading) return window.__nmsChartLoading;
    window.__nmsChartLoading = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = CHART_SRC;
      s.async = true;
      s.onload = function () { resolve(window.Chart); };
      s.onerror = function () { reject(new Error('Chart.js gagal dimuat')); };
      document.head.appendChild(s);
    });
    return window.__nmsChartLoading;
  }

  function formatValue(value, unit) {
    if (value == null || !isFinite(Number(value))) return '—';
    var n = Number(value);
    var u = String(unit || '');
    if (u === 'bps' || u === 'Bps' || u === 'bit/s') {
      var abs = Math.abs(n);
      if (abs >= 1e9) return (n / 1e9).toFixed(2) + ' Gbps';
      if (abs >= 1e6) return (n / 1e6).toFixed(2) + ' Mbps';
      if (abs >= 1e3) return (n / 1e3).toFixed(2) + ' Kbps';
      return n.toFixed(0) + ' bps';
    }
    if (u === '%') return n.toFixed(1) + '%';
    if (u === 'ms') return Math.round(n) + ' ms';
    return n.toFixed(1) + (u ? ' ' + u : '');
  }

  function thresholdPercent(graph) {
    var pct = Number(graph && graph.thresholdPct);
    if (!isFinite(pct)) return 95;
    return Math.min(100, Math.max(1, pct));
  }

  function directionTh(stats, percent) {
    if (!stats) return null;
    if (stats.billed != null && isFinite(Number(stats.billed))) return Number(stats.billed);
    if (stats.max == null || !isFinite(Number(stats.max))) return null;
    return Number(stats.max) * percent / 100;
  }

  function lineThreshold(graph) {
    if (graph.threshold != null && isFinite(Number(graph.threshold))) return Number(graph.threshold);
    var pct = thresholdPercent(graph);
    var inbound = directionTh(graph.inbound, pct);
    var outbound = directionTh(graph.outbound, pct);
    var values = [inbound, outbound].filter(function (v) { return v != null && isFinite(v); });
    if (!values.length) return null;
    return Math.max.apply(null, values);
  }

  function statOf(obj, key) {
    if (!obj || obj[key] == null) return null;
    return obj[key];
  }

  function formatTick(ts, spanMs) {
    var d = new Date(Number(ts));
    if (isNaN(d.getTime())) return '';
    var time = d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
    if (spanMs != null && spanMs <= 24 * 60 * 60 * 1000) return time;
    var day = d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
    return day + ' ' + time;
  }

  function chartTheme() {
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    var cs = getComputedStyle(document.documentElement);
    var text = (cs.getPropertyValue('--text-muted') || '').trim();
    return {
      text: text || (dark ? '#cbd5e1' : '#64748b'),
      grid: dark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(15, 23, 42, 0.08)'
    };
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function interfaceName(graph) {
    return graph.name || graph.graphName || graph.interfaceKey || 'Graph';
  }

  function cardTitle(graph, audience) {
    if (audience === 'management') {
      var parts = [];
      if (graph.tenantName) parts.push(graph.tenantName);
      if (graph.routerName) parts.push(graph.routerName);
      if (parts.length) return parts.join(', ');
    }
    return interfaceName(graph);
  }

  function cardMeta(graph, audience) {
    if (audience === 'management') return interfaceName(graph);
    var parts = [];
    if (graph.routerName) parts.push(graph.routerName);
    if (graph.deviceName) parts.push(graph.deviceName);
    if (graph.interfaceKey) parts.push(graph.interfaceKey);
    return parts.join(' · ');
  }

  function statBits(label, value, unit) {
    return label + ' <b>' + formatValue(value, unit) + '</b>';
  }

  function directionRow(label, color, stats, unit, percent) {
    var th = directionTh(stats, percent);
    return '<div class="nms-mrtg-legend__row"><i class="nms-mrtg-swatch" style="background:' + escapeHtml(color) + '"></i><span>'
      + escapeHtml(label) + ' '
      + statBits('Min', statOf(stats, 'min'), unit) + ' · '
      + statBits('Avg', statOf(stats, 'avg'), unit) + ' · '
      + statBits('Max 100%', statOf(stats, 'max'), unit) + ' · '
      + statBits('TH ' + percent + '%', th, unit)
      + '</span></div>';
  }

  function statsHtml(graph) {
    var unit = graph.unit;
    if (graph.kind === 'probe') {
      return '<div class="nms-mrtg-legend"><div class="nms-mrtg-legend__row"><span>'
        + statBits('Min', graph.min, unit) + ' · '
        + statBits('Avg', graph.avg, unit) + ' · '
        + statBits('Max', graph.max, unit) + ' · '
        + statBits('Ambang', graph.threshold, unit)
        + '</span></div></div>';
    }
    var pct = thresholdPercent(graph);
    return '<div class="nms-mrtg-legend">'
      + directionRow('Masuk', graph.colorIn || '#1f8a3b', graph.inbound, unit, pct)
      + directionRow('Keluar', graph.colorOut || '#1d4e89', graph.outbound, unit, pct)
      + '</div>';
  }

  function draw(canvas, graph, axis, drawOpts) {
    if (!window.Chart || !canvas) return null;
    var existing = window.Chart.getChart(canvas);
    if (existing) existing.destroy();
    var points = Array.isArray(graph.points) ? graph.points : [];
    if (!points.length) return null;
    var xMin = points[0].t;
    var xMax = points[points.length - 1].t;
    points.forEach(function (p) {
      if (p.t < xMin) xMin = p.t;
      if (p.t > xMax) xMax = p.t;
    });
    if (axis && isFinite(axis.min) && axis.min < xMin && (xMin - axis.min) < 2 * 60 * 1000) xMin = axis.min;
    if (axis && isFinite(axis.max) && axis.max > xMax && (axis.max - xMax) < 2 * 60 * 1000) xMax = axis.max;
    if (!(xMax > xMin)) xMax = xMin + 60 * 1000;
    var pct = thresholdPercent(graph);
    var limit = lineThreshold(graph);
    var datasets = graph.kind === 'probe'
      ? [{
          label: interfaceName(graph),
          data: points.map(function (p) { return { x: p.t, y: p.v }; }),
          borderColor: graph.colorProbe || '#1f8a3b',
          backgroundColor: 'rgba(31, 138, 59, 0.18)',
          fill: true,
          tension: 0.2,
          pointRadius: 0,
          spanGaps: true
        }]
      : [
          {
            label: 'Masuk',
            data: points.map(function (p) { return { x: p.t, y: p.in }; }),
            borderColor: graph.colorIn || '#1f8a3b',
            backgroundColor: 'rgba(31, 138, 59, 0.16)',
            fill: true,
            tension: 0.15,
            pointRadius: 0,
            spanGaps: true
          },
          {
            label: 'Keluar',
            data: points.map(function (p) { return { x: p.t, y: p.out }; }),
            borderColor: graph.colorOut || '#1d4e89',
            tension: 0.15,
            pointRadius: 0,
            spanGaps: true
          }
        ];
    if (limit != null) {
      datasets.push({
        label: 'TH ' + pct + '%',
        thLine: true,
        data: [
          { x: xMin, y: limit },
          { x: xMax, y: limit }
        ],
        borderColor: graph.colorThreshold || '#c42318',
        borderDash: [4, 4],
        borderWidth: 1.5,
        pointRadius: 0,
        fill: false,
        tension: 0
      });
    }
    var span = xMax - xMin;
    var colors = (drawOpts && drawOpts.theme) || chartTheme();
    var responsive = !(drawOpts && drawOpts.responsive === false);
    var chart = new window.Chart(canvas, {
      type: 'line',
      data: { datasets: datasets },
      options: {
        responsive: responsive,
        maintainAspectRatio: false,
        devicePixelRatio: (drawOpts && drawOpts.devicePixelRatio) || undefined,
        animation: false,
        parsing: false,
        layout: { padding: { left: 0, right: 2, top: 8, bottom: 0 } },
        color: colors.text,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            enabled: !(drawOpts && drawOpts.tooltip === false),
            filter: function (item) { return !item.dataset.thLine; },
            callbacks: {
              title: function (items) { return items.length ? formatTick(items[0].parsed.x) : ''; },
              label: function (item) { return item.dataset.label + ': ' + formatValue(item.parsed.y, graph.unit); }
            }
          },
          thLabel: { value: limit, text: 'TH ' + pct + '%', color: graph.colorThreshold || '#c42318' }
        },
        scales: {
          x: {
            type: 'linear',
            min: xMin,
            max: xMax,
            offset: false,
            bounds: 'data',
            grace: 0,
            ticks: {
              color: colors.text,
              maxTicksLimit: span > 8 * 24 * 60 * 60 * 1000 ? 8 : 6,
              maxRotation: 0,
              autoSkip: true,
              callback: function (v) { return formatTick(v, span); }
            },
            grid: { color: colors.grid, offset: false },
            border: { color: colors.grid }
          },
          y: {
            min: 0,
            ticks: {
              color: colors.text,
              maxTicksLimit: 5,
              callback: function (v) { return formatValue(v, graph.unit); }
            },
            grid: { color: colors.grid },
            border: { color: colors.grid }
          }
        }
      },
      plugins: [{
        id: 'tightX',
        beforeBuildTicks: function (chart) {
          var x = chart.scales && chart.scales.x;
          if (!x) return;
          x.options.min = xMin;
          x.options.max = xMax;
          x.options.offset = false;
          x.options.grace = 0;
          x.min = xMin;
          x.max = xMax;
        },
        afterBuildTicks: function (chart) {
          var x = chart.scales && chart.scales.x;
          if (!x) return;
          x.min = xMin;
          x.max = xMax;
        }
      }, {
        id: 'thLabel',
        afterDraw: function (chart, args, opts) {
          if (opts.value == null || !chart.scales.y) return;
          var y = chart.scales.y.getPixelForValue(opts.value);
          var area = chart.chartArea;
          if (y < area.top || y > area.bottom) return;
          var ctx = chart.ctx;
          ctx.save();
          ctx.fillStyle = opts.color || '#c42318';
          ctx.font = '11px sans-serif';
          ctx.textAlign = 'right';
          ctx.fillText(opts.text || '', area.right - 4, Math.max(area.top + 12, y - 4));
          ctx.restore();
        }
      }]
    });
    if (responsive) {
      requestAnimationFrame(function () {
        if (!canvas.isConnected || !window.Chart) return;
        var live = window.Chart.getChart(canvas);
        if (live) live.resize();
      });
    }
    return chart;
  }

  function axisFromPayload(payload) {
    var min = Number(payload && payload.fromMs);
    var max = Number(payload && payload.toMs);
    if (!isFinite(min) || !isFinite(max) || !(max > min)) return null;
    return { min: min, max: max };
  }

  function loadExternalScript(src) {
    var key = '__nmsScript:' + src;
    if (window[key]) return window[key];
    window[key] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('Gagal memuat ' + src)); };
      document.head.appendChild(s);
    });
    return window[key];
  }

  function loadJsPdf() {
    if (window.jspdf && window.jspdf.jsPDF) return Promise.resolve(window.jspdf.jsPDF);
    return loadExternalScript('https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js')
      .then(function () {
        if (!window.jspdf || !window.jspdf.jsPDF) throw new Error('jsPDF tidak tersedia');
        return window.jspdf.jsPDF;
      });
  }

  function fileSlug(value) {
    var slug = String(value || 'mrtg')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return slug || 'mrtg';
  }

  function downloadDataUrl(dataUrl, filename) {
    var a = document.createElement('a');
    a.href = dataUrl;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function cleanText(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function cardExportMeta(card) {
    var graph = card && card.__nmsMrtgGraph;
    var title = cleanText((card.querySelector('.nms-mrtg-card__title') || {}).textContent)
      || (graph ? interfaceName(graph) : 'MRTG');
    var meta = cleanText((card.querySelector('.nms-mrtg-card__meta') || {}).textContent);
    var stats = Array.prototype.map.call(card.querySelectorAll('.nms-mrtg-legend__row'), function (row) {
      return cleanText(row.textContent);
    }).filter(Boolean);
    var rangeLabel = '';
    if (graph && Array.isArray(graph.points) && graph.points.length) {
      var first = graph.points[0].t;
      var last = graph.points[graph.points.length - 1].t;
      if (isFinite(first) && isFinite(last)) {
        rangeLabel = formatTick(first) + ' – ' + formatTick(last, last - first);
      }
    }
    return { title: title, meta: meta, stats: stats, rangeLabel: rangeLabel, graph: graph };
  }

  function wrapCanvasText(ctx, text, maxWidth) {
    var words = String(text || '').split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    var lines = [];
    var line = words[0];
    for (var i = 1; i < words.length; i++) {
      var trial = line + ' ' + words[i];
      if (ctx.measureText(trial).width <= maxWidth) line = trial;
      else {
        lines.push(line);
        line = words[i];
      }
    }
    lines.push(line);
    return lines;
  }

  function exportTheme() {
    return { text: '#475569', grid: 'rgba(15, 23, 42, 0.10)' };
  }

  function waitTwoFrames() {
    return new Promise(function (resolve) {
      requestAnimationFrame(function () {
        requestAnimationFrame(resolve);
      });
    });
  }

  function renderChartImage(graph, axis, width, height) {
    return loadChart().then(function () {
      var host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:fixed;left:-10000px;top:0;width:' + width + 'px;height:' + height
        + 'px;overflow:hidden;pointer-events:none;opacity:0;';
      var canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.style.width = width + 'px';
      canvas.style.height = height + 'px';
      host.appendChild(canvas);
      document.body.appendChild(host);

      var chart = draw(canvas, graph, axis, {
        theme: exportTheme(),
        responsive: false,
        tooltip: false,
        devicePixelRatio: 2
      });
      if (!chart) {
        host.remove();
        throw new Error('Chart gagal digambar untuk ekspor');
      }

      return waitTwoFrames().then(function () {
        var dataUrl = chart.toBase64Image('image/png', 1);
        chart.destroy();
        host.remove();
        return { dataUrl: dataUrl, width: width, height: height };
      });
    });
  }

  function composeExportCanvas(meta, chartImage) {
    var width = 1600;
    var padX = 56;
    var padTop = 48;
    var padBottom = 48;
    var chartW = width - padX * 2;
    var chartH = Math.round(chartW * (chartImage.height / chartImage.width));
    var measure = document.createElement('canvas').getContext('2d');
    var contentW = width - padX * 2;
    var y = padTop;

    measure.font = '700 34px "Segoe UI", system-ui, sans-serif';
    var titleLines = wrapCanvasText(measure, meta.title, contentW);
    y += titleLines.length * 42;

    var metaLines = [];
    if (meta.meta) {
      measure.font = '500 18px "Segoe UI", system-ui, sans-serif';
      metaLines = wrapCanvasText(measure, meta.meta, contentW);
      y += 10 + metaLines.length * 26;
    }

    if (meta.rangeLabel) y += 28;
    y += 18;

    measure.font = '500 17px "Segoe UI", system-ui, sans-serif';
    var statsBlocks = meta.stats.map(function (line) {
      return wrapCanvasText(measure, line, contentW);
    });
    statsBlocks.forEach(function (lines) {
      y += lines.length * 24 + 8;
    });

    y += 20 + chartH + padBottom;

    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.ceil(y);
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    var cursor = padTop;
    ctx.fillStyle = '#0f172a';
    ctx.font = '700 34px "Segoe UI", system-ui, sans-serif';
    titleLines.forEach(function (line) {
      ctx.fillText(line, padX, cursor + 30);
      cursor += 42;
    });

    if (metaLines.length) {
      cursor += 6;
      ctx.fillStyle = '#64748b';
      ctx.font = '500 18px "Segoe UI", system-ui, sans-serif';
      metaLines.forEach(function (line) {
        ctx.fillText(line, padX, cursor + 18);
        cursor += 26;
      });
    }

    if (meta.rangeLabel) {
      cursor += 8;
      ctx.fillStyle = '#94a3b8';
      ctx.font = '500 15px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(meta.rangeLabel, padX, cursor + 14);
      cursor += 28;
    }

    cursor += 14;
    ctx.fillStyle = '#334155';
    ctx.font = '500 17px "Segoe UI", system-ui, sans-serif';
    statsBlocks.forEach(function (lines) {
      lines.forEach(function (line) {
        ctx.fillText(line, padX, cursor + 16);
        cursor += 24;
      });
      cursor += 8;
    });

    cursor += 12;
    var img = new Image();
    return new Promise(function (resolve, reject) {
      img.onload = function () {
        ctx.drawImage(img, padX, cursor, chartW, chartH);
        resolve(canvas);
      };
      img.onerror = function () { reject(new Error('Gagal memuat gambar chart')); };
      img.src = chartImage.dataUrl;
    });
  }

  function prepareExportPayload(card) {
    var meta = cardExportMeta(card);
    if (!meta.graph || !meta.graph.points || !meta.graph.points.length) {
      return Promise.reject(new Error('Tidak ada data graph untuk diekspor'));
    }
    return renderChartImage(meta.graph, card.__nmsMrtgAxis || null, 1400, 520)
      .then(function (chartImage) {
        return { meta: meta, chartImage: chartImage };
      });
  }

  function setExportBusy(btn, busy) {
    if (!btn) return;
    btn.disabled = !!busy;
    btn.classList.toggle('is-busy', !!busy);
  }

  function exportCardAsJpg(card, btn) {
    var fallbackTitle = cleanText((card.querySelector('.nms-mrtg-card__title') || {}).textContent) || 'mrtg';
    setExportBusy(btn, true);
    return prepareExportPayload(card).then(function (payload) {
      return composeExportCanvas(payload.meta, payload.chartImage).then(function (canvas) {
        downloadDataUrl(canvas.toDataURL('image/jpeg', 0.95), fileSlug(payload.meta.title || fallbackTitle) + '-mrtg.jpg');
      });
    }).catch(function (err) {
      console.warn('[mrtg] export jpg:', err);
      window.alert('Gagal mengekspor JPG. Coba lagi.');
    }).finally(function () {
      setExportBusy(btn, false);
    });
  }

  function pdfWriteWrapped(pdf, text, x, y, maxWidth, lineHeight) {
    var lines = pdf.splitTextToSize(String(text || ''), maxWidth);
    pdf.text(lines, x, y);
    return y + lines.length * lineHeight;
  }

  function exportCardAsPdf(card, btn) {
    var fallbackTitle = cleanText((card.querySelector('.nms-mrtg-card__title') || {}).textContent) || 'mrtg';
    setExportBusy(btn, true);
    return Promise.all([prepareExportPayload(card), loadJsPdf()]).then(function (parts) {
      var payload = parts[0];
      var JsPDF = parts[1];
      var meta = payload.meta;
      var chartImage = payload.chartImage;
      var pdf = new JsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4' });
      var pageW = pdf.internal.pageSize.getWidth();
      var pageH = pdf.internal.pageSize.getHeight();
      var margin = 36;
      var contentW = pageW - margin * 2;
      var y = margin + 8;

      pdf.setTextColor(15, 23, 42);
      pdf.setFont('helvetica', 'bold');
      pdf.setFontSize(18);
      y = pdfWriteWrapped(pdf, meta.title, margin, y, contentW, 22);
      y += 6;

      if (meta.meta) {
        pdf.setTextColor(100, 116, 139);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(11);
        y = pdfWriteWrapped(pdf, meta.meta, margin, y, contentW, 15);
        y += 4;
      }

      if (meta.rangeLabel) {
        pdf.setTextColor(148, 163, 184);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(9);
        y = pdfWriteWrapped(pdf, meta.rangeLabel, margin, y, contentW, 12);
        y += 6;
      }

      if (meta.stats.length) {
        pdf.setTextColor(51, 65, 85);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(10);
        meta.stats.forEach(function (line) {
          y = pdfWriteWrapped(pdf, line, margin, y, contentW, 13);
          y += 2;
        });
        y += 8;
      }

      var chartMaxH = Math.max(120, pageH - y - margin);
      var ratio = Math.min(contentW / chartImage.width, chartMaxH / chartImage.height);
      var drawW = chartImage.width * ratio;
      var drawH = chartImage.height * ratio;
      var chartX = margin + (contentW - drawW) / 2;
      pdf.addImage(chartImage.dataUrl, 'PNG', chartX, y, drawW, drawH);
      pdf.save(fileSlug(meta.title || fallbackTitle) + '-mrtg.pdf');
    }).catch(function (err) {
      console.warn('[mrtg] export pdf:', err);
      window.alert('Gagal mengekspor PDF. Coba lagi.');
    }).finally(function () {
      setExportBusy(btn, false);
    });
  }

  function bindExportActions(root) {
    if (!root || root.__nmsMrtgExportBound) return;
    root.__nmsMrtgExportBound = true;
    root.addEventListener('click', function (ev) {
      var btn = ev.target && ev.target.closest
        ? ev.target.closest('[data-mrtg-export]')
        : null;
      if (!btn || !root.contains(btn)) return;
      var card = btn.closest('.nms-mrtg-card');
      if (!card) return;
      ev.preventDefault();
      var kind = btn.getAttribute('data-mrtg-export');
      if (kind === 'jpg') exportCardAsJpg(card, btn);
      else if (kind === 'pdf') exportCardAsPdf(card, btn);
    });
  }

  function exportActionsHtml(canExport) {
    if (!canExport) return '';
    return '<div class="nms-mrtg-card__actions" role="group" aria-label="Ekspor graph">'
      + '<button type="button" class="nms-mrtg-export-btn nms-mrtg-export-btn--pdf" data-mrtg-export="pdf" title="Export PDF">'
      + '<i class="bi bi-file-earmark-pdf" aria-hidden="true"></i><span>Export PDF</span></button>'
      + '<button type="button" class="nms-mrtg-export-btn nms-mrtg-export-btn--jpg" data-mrtg-export="jpg" title="Export JPG">'
      + '<i class="bi bi-file-earmark-image" aria-hidden="true"></i><span>Export JPG</span></button>'
      + '</div>';
  }

  var renderSeq = 0;
  var lastRender = null;

  function render(el, payload, options) {
    lastRender = { el: el, payload: payload, options: options };
    if (!el) return Promise.resolve();
    bindExportActions(el);
    var seq = ++renderSeq;
    var audience = options && options.audience === 'management' ? 'management' : 'tenant';
    var showExport = !options || options.export !== false;
    var emptyText = options && options.emptyText
      ? options.emptyText
      : 'Belum ada graph MRTG yang dipetakan.';
    if (!payload || payload.success === false) {
      el.innerHTML = '<div class="col-12"><div class="nms-mrtg-banner">'
        + escapeHtml((payload && payload.message) || 'Gagal memuat graph MRTG.')
        + '</div></div>';
      return Promise.resolve();
    }
    var graphs = Array.isArray(payload.graphs) ? payload.graphs : [];
    if (!graphs.length) {
      el.innerHTML = '<div class="col-12"><div class="nms-mrtg-empty">' + escapeHtml(emptyText) + '</div></div>';
      return Promise.resolve();
    }
    var axis = axisFromPayload(payload);
    var colClass = audience === 'management' ? 'col-12' : 'col-xl-6';
    el.innerHTML = graphs.map(function (graph, index) {
      var canExport = showExport && !graph.error && graph.points && graph.points.length;
      var body = graph.error
        ? '<div class="nms-mrtg-card__error">' + escapeHtml(graph.error) + '</div>'
        : (graph.points && graph.points.length
            ? '<div class="nms-mrtg-card__canvas"><canvas id="nmsMrtgCanvas-' + index + '"></canvas></div>'
            : '<div class="nms-mrtg-card__error">Belum ada histori pada rentang ini.</div>');
      var meta = cardMeta(graph, audience);
      return '<div class="' + colClass + '"><div class="nms-mrtg-card' + (audience === 'management' ? ' nms-mrtg-card--management' : '') + '" data-mrtg-card="' + index + '">'
        + '<div class="nms-mrtg-card__head"><div>'
        + '<div class="nms-mrtg-card__title">' + escapeHtml(cardTitle(graph, audience)) + '</div>'
        + (meta ? '<div class="nms-mrtg-card__meta">' + escapeHtml(meta) + '</div>' : '')
        + '</div>'
        + exportActionsHtml(canExport)
        + '</div>'
        + (graph.error ? '' : statsHtml(graph))
        + body
        + '</div></div>';
    }).join('');
    Array.prototype.forEach.call(el.querySelectorAll('[data-mrtg-card]'), function (card) {
      var index = Number(card.getAttribute('data-mrtg-card'));
      if (!isFinite(index) || !graphs[index]) return;
      card.__nmsMrtgGraph = graphs[index];
      card.__nmsMrtgAxis = axis;
    });
    var needsChart = graphs.some(function (g) { return !g.error && g.points && g.points.length; });
    if (!needsChart) return Promise.resolve();
    return loadChart().then(function () {
      if (seq !== renderSeq) return;
      graphs.forEach(function (graph, index) {
        if (graph.error || !graph.points || !graph.points.length) return;
        draw(document.getElementById('nmsMrtgCanvas-' + index), graph, axis);
      });
    }).catch(function () {
      el.insertAdjacentHTML('afterbegin', '<div class="col-12"><div class="nms-mrtg-banner">Grafik tidak dapat digambar. Data NMS tetap dimuat, tetapi library chart gagal dibuka.</div></div>');
    });
  }

  if (!window.__nmsMrtgThemeWatch) {
    window.__nmsMrtgThemeWatch = true;
    new MutationObserver(function () {
      if (!lastRender || !lastRender.el || !document.body.contains(lastRender.el)) return;
      render(lastRender.el, lastRender.payload, lastRender.options);
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  window.NmsMrtg = { render: render, loadChart: loadChart };
})();
