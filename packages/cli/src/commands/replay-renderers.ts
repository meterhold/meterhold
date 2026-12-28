import type { ReplayReport } from "./replay.js";

export interface ReplayReportRenderer {
  readonly format: "text" | "json" | "markdown" | "html";
  render(report: ReplayReport): string;
}

function formatUsd(microUsd: number): string {
  const safe = Number.isFinite(microUsd) ? microUsd : 0;
  return `$${(safe / 1_000_000).toFixed(2)}`;
}

function formatPct(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return "N/A";
  return `${val.toFixed(2)}%`;
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ").replaceAll("\r", "");
}

/**
 * Strict HTML5 & inline-SVG entity escaping (`&`, `<`, `>`, `"`, `'`).
 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export class TextReplayRenderer implements ReplayReportRenderer {
  readonly format = "text" as const;

  render(report: ReplayReport): string {
    const lines = [
      "MeterHold AI Gross-Margin & Blast-Radius Replay",
      "===============================================",
      `Records: ${report.totalRecords} processed | ${report.skippedLines} skipped | ${report.outOfOrderTimestamps} out-of-order | ${report.unmappedSpendRecords} unmapped spend SKUs`,
      `Active Tenant-Months: ${report.baseline.activeTenantMonths} (Default Seat/Unit Rev: ${formatUsd(report.config.unitRevenueMicroUsd)}, Monthly Cap: ${formatUsd(report.config.capMicroUsd)}, Soft-Warn: ${report.config.softWarnPct}%)`,
      "",
      "Baseline GAAP Spend Breakdown:",
      `  Total Spend:        ${formatUsd(report.baseline.totalMicroUsd)}`,
      `  Customer COGS:      ${formatUsd(report.baseline.cogsMicroUsd)}`,
      `  Unclassified:       ${formatUsd(report.baseline.unclassifiedMicroUsd)}`,
      `  Internal R&D:       ${formatUsd(report.baseline.rndMicroUsd)} (excluded from customer gross margin)`,
      `  Internal Eval:      ${formatUsd(report.baseline.evalMicroUsd)} (excluded from customer gross margin)`,
      `  Baseline Margin:    ${formatPct(report.baseline.grossMarginPct)} (${report.baseline.negativeMarginTenantMonths} negative-margin tenant-months)`,
      "",
      "Projected with MeterHold In-Account Controls:",
      `  Protected COGS:     ${formatUsd(report.projected.protectedCogsMicroUsd)}`,
      `  Recoverable Margin: ${formatUsd(report.projected.recoverableMarginMicroUsd)}`,
      `  Projected Margin:   ${formatPct(report.projected.grossMarginPct)}`,
      `  Interventions:      ${report.projected.downgradedCalls} downgraded | ${report.projected.salvagedLoops} salvaged loops | ${report.projected.suppressedRetryCalls} suppressed retries | ${report.projected.monthlyCapDenials} cap denials`,
      "",
      `Long-Context Cliffs (>200k): ${report.longContextCliffs.calls} calls (${formatUsd(report.longContextCliffs.baselineMicroUsd)})`,
      `Loop Telemetry: ${report.loops.observability} (${report.loops.clustersDetected} loop clusters)`,
    ];

    if (report.topNegativeMarginTenantMonths.length > 0) {
      lines.push("", "Top Negative-Margin Tenant-Months:");
      for (const row of report.topNegativeMarginTenantMonths) {
        lines.push(
          `  ${row.tenantId} (${row.period}): Rev ${formatUsd(row.revenueMicroUsd)} | Baseline COGS ${formatUsd(row.baselineCogsMicroUsd)} (${formatPct(row.baselineMarginPct)}) -> Projected ${formatUsd(row.projectedCogsMicroUsd)} (${formatPct(row.projectedMarginPct)})`,
        );
      }
    }

    lines.push("", `Disclaimer: ${report.disclaimer}`);
    return lines.join("\n");
  }
}

export class JsonReplayRenderer implements ReplayReportRenderer {
  readonly format = "json" as const;

  render(report: ReplayReport): string {
    return JSON.stringify(report, null, 2);
  }
}

export class MarkdownReplayRenderer implements ReplayReportRenderer {
  readonly format = "markdown" as const;

  render(report: ReplayReport): string {
    const baselineCustomerCogs =
      report.baseline.cogsMicroUsd + report.baseline.unclassifiedMicroUsd;
    const fallbackLabel = report.config.fallbackModel ?? "rate-card default";
    const projectedNegativeTop = report.topNegativeMarginTenantMonths.filter(
      (r) => r.projectedCogsMicroUsd > r.revenueMicroUsd,
    ).length;
    const projectedNegativeLabel =
      report.baseline.negativeMarginTenantMonths > report.topNegativeMarginTenantMonths.length
        ? `${projectedNegativeTop} (of top ${report.topNegativeMarginTenantMonths.length})`
        : String(projectedNegativeTop);

    const lines = [
      "# MeterHold AI Gross-Margin & Blast-Radius Replay",
      "",
      `- **Records Processed:** ${report.totalRecords} (${report.skippedLines} skipped, ${report.outOfOrderTimestamps} out-of-order, ${report.unmappedSpendRecords} unmapped spend SKUs)`,
      `- **Active Tenant-Months:** ${report.baseline.activeTenantMonths} (Default Seat/Unit Rev: ${formatUsd(report.config.unitRevenueMicroUsd)}, Monthly Cap: ${formatUsd(report.config.capMicroUsd)}, Soft-Warn: ${report.config.softWarnPct}%, Fallback: \`${escapeMarkdownCell(fallbackLabel)}\`)`,
      "",
      "## Executive Margin Comparison",
      "",
      "| Metric | Baseline | MeterHold Protected | Impact |",
      "| :--- | ---: | ---: | ---: |",
      `| Customer COGS | ${formatUsd(baselineCustomerCogs)} | ${formatUsd(report.projected.protectedCogsMicroUsd)} | -${formatUsd(report.projected.recoverableMarginMicroUsd)} |`,
      `| Portfolio Gross Margin | ${formatPct(report.baseline.grossMarginPct)} | ${formatPct(report.projected.grossMarginPct)} | +${formatUsd(report.projected.recoverableMarginMicroUsd)} recoverable |`,
      `| Negative-Margin Tenant-Months | ${report.baseline.negativeMarginTenantMonths} | ${projectedNegativeLabel} | Blast-radius contained |`,
      "",
      "## GAAP Spend Breakdown",
      "",
      "| GAAP Bucket | Baseline Spend | Customer Gross-Margin Treatment |",
      "| :--- | ---: | :--- |",
      `| Customer COGS | ${formatUsd(report.baseline.cogsMicroUsd)} | Included in customer COGS |`,
      `| Unclassified | ${formatUsd(report.baseline.unclassifiedMicroUsd)} | Conservatively included in customer COGS |`,
      `| Internal R&D (\`R_AND_D\`) | ${formatUsd(report.baseline.rndMicroUsd)} | Excluded from customer gross margin |`,
      `| Internal Eval (\`EVAL\`) | ${formatUsd(report.baseline.evalMicroUsd)} | Excluded from customer gross margin |`,
      `| **Total Provider Spend** | **${formatUsd(report.baseline.totalMicroUsd)}** | **Exact 4-bucket reconciliation** |`,
      "",
      "## In-Account Pre-Authorization Interventions",
      "",
      "| Control Mechanism | Count / Exposure |",
      "| :--- | ---: |",
      `| Soft-Warn Tier-Downs (Downgraded Calls) | ${report.projected.downgradedCalls} calls |`,
      `| Runaway Loop Clusters Detected (\`${escapeMarkdownCell(report.loops.observability)}\`) | ${report.loops.clustersDetected} clusters (${report.projected.salvagedLoops} salvaged, ${report.projected.suppressedRetryCalls} suppressed retries) |`,
      `| Hard Monthly Cap Denials | ${report.projected.monthlyCapDenials} calls |`,
      `| Long-Context Cliffs (>200K tokens) | ${report.longContextCliffs.calls} calls (${formatUsd(report.longContextCliffs.baselineMicroUsd)}) |`,
    ];

    if (report.topNegativeMarginTenantMonths.length > 0) {
      lines.push(
        "",
        "## Top Negative-Margin Tenant-Months",
        "",
        "| Tenant | Period | Seat Revenue | Baseline COGS | Baseline Margin | Protected COGS | Protected Margin |",
        "| :--- | :--- | ---: | ---: | ---: | ---: | ---: |",
      );
      for (const row of report.topNegativeMarginTenantMonths) {
        lines.push(
          `| ${escapeMarkdownCell(row.tenantId)} | ${escapeMarkdownCell(row.period)} | ${formatUsd(row.revenueMicroUsd)} | ${formatUsd(row.baselineCogsMicroUsd)} | ${formatPct(row.baselineMarginPct)} | ${formatUsd(row.projectedCogsMicroUsd)} | ${formatPct(row.projectedMarginPct)} |`,
        );
      }
    }

    lines.push("", `> **Disclaimer:** ${escapeMarkdownCell(report.disclaimer)}`);
    return lines.join("\n");
  }
}

function clampSvgWidth(value: number, maxValue: number, maxWidthPx: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(maxValue) || value <= 0 || maxValue <= 0) {
    return 0;
  }
  const scaled = (value / maxValue) * maxWidthPx;
  return Math.max(2, Math.min(maxWidthPx, Math.round(scaled * 100) / 100));
}

function buildCogsComparisonSvg(report: ReplayReport): string {
  const baselineCogs = report.baseline.cogsMicroUsd + report.baseline.unclassifiedMicroUsd;
  const protectedCogs = report.projected.protectedCogsMicroUsd;
  const recoverable = report.projected.recoverableMarginMicroUsd;
  const maxVal = Math.max(1, baselineCogs, protectedCogs);
  const maxBarPx = 360;

  const baseWidth = clampSvgWidth(baselineCogs, maxVal, maxBarPx);
  const protWidth = clampSvgWidth(protectedCogs, maxVal, maxBarPx);
  const recWidth = clampSvgWidth(recoverable, maxVal, maxBarPx);

  return [
    `<svg viewBox="0 0 800 166" role="img" aria-label="Baseline versus MeterHold Protected Customer COGS" class="chart-svg">`,
    `  <text x="16" y="34" class="svg-label">Baseline Customer COGS</text>`,
    `  <rect x="200" y="16" width="${baseWidth}" height="26" rx="5" fill="#dc2626"></rect>`,
    `  <text x="${208 + baseWidth}" y="34" class="svg-value">${escapeHtml(formatUsd(baselineCogs))} (${escapeHtml(formatPct(report.baseline.grossMarginPct))} margin)</text>`,
    `  <text x="16" y="84" class="svg-label">MeterHold Protected COGS</text>`,
    `  <rect x="200" y="66" width="${protWidth}" height="26" rx="5" fill="#059669"></rect>`,
    `  <text x="${208 + protWidth}" y="84" class="svg-value">${escapeHtml(formatUsd(protectedCogs))} (${escapeHtml(formatPct(report.projected.grossMarginPct))} margin)</text>`,
    `  <text x="16" y="134" class="svg-label">Recoverable Margin</text>`,
    `  <rect x="200" y="116" width="${recWidth}" height="26" rx="5" fill="#2563eb"></rect>`,
    `  <text x="${208 + recWidth}" y="134" class="svg-value">+${escapeHtml(formatUsd(recoverable))}</text>`,
    `</svg>`,
  ].join("\n");
}

function buildBleederTenantsSvg(report: ReplayReport): string {
  const rows = report.topNegativeMarginTenantMonths.slice(0, 5);
  if (rows.length === 0) {
    return [
      `<svg viewBox="0 0 800 72" role="img" aria-label="No negative-margin tenant-months observed" class="chart-svg">`,
      `  <text x="16" y="42" class="svg-label">Zero negative-margin tenant-months detected in replay window.</text>`,
      `</svg>`,
    ].join("\n");
  }

  let maxMicro = 1;
  for (const row of rows) {
    maxMicro = Math.max(
      maxMicro,
      row.baselineCogsMicroUsd,
      row.projectedCogsMicroUsd,
      row.revenueMicroUsd,
    );
  }

  const rowHeight = 56;
  const totalHeight = 24 + rows.length * rowHeight;
  const maxBarPx = 340;
  const svgLines = [
    `<svg viewBox="0 0 800 ${totalHeight}" role="img" aria-label="Top negative-margin tenant-months before and after MeterHold" class="chart-svg">`,
  ];

  rows.forEach((row, idx) => {
    const yBase = 20 + idx * rowHeight;
    const baseW = clampSvgWidth(row.baselineCogsMicroUsd, maxMicro, maxBarPx);
    const protW = clampSvgWidth(row.projectedCogsMicroUsd, maxMicro, maxBarPx);
    const revX = 210 + clampSvgWidth(row.revenueMicroUsd, maxMicro, maxBarPx);
    const label =
      row.tenantId.length > 22 ? `${row.tenantId.slice(0, 21)}…` : row.tenantId;

    svgLines.push(
      `  <text x="16" y="${yBase + 16}" class="svg-label">${escapeHtml(label)}</text>`,
      `  <text x="16" y="${yBase + 33}" class="svg-sub">${escapeHtml(row.period)} · Rev ${escapeHtml(formatUsd(row.revenueMicroUsd))}</text>`,
      `  <rect x="210" y="${yBase + 2}" width="${baseW}" height="14" rx="3" fill="#ef4444"></rect>`,
      `  <text x="${218 + baseW}" y="${yBase + 13}" class="svg-value">${escapeHtml(formatUsd(row.baselineCogsMicroUsd))} (${escapeHtml(formatPct(row.baselineMarginPct))})</text>`,
      `  <rect x="210" y="${yBase + 20}" width="${protW}" height="14" rx="3" fill="#10b981"></rect>`,
      `  <text x="${218 + protW}" y="${yBase + 31}" class="svg-value">${escapeHtml(formatUsd(row.projectedCogsMicroUsd))} (${escapeHtml(formatPct(row.projectedMarginPct))})</text>`,
      `  <line x1="${revX}" y1="${yBase}" x2="${revX}" y2="${yBase + 36}" stroke="#0f172a" stroke-width="1.5" stroke-dasharray="3 2"></line>`,
    );
  });

  svgLines.push(`</svg>`);
  return svgLines.join("\n");
}

/**
 * Self-contained, 100% offline executive HTML5 Margin Autopsy report with inline CSS,
 * `@media print` stylesheet, inline SVG comparison charts, zero external URLs,
 * and strict HTML entity escaping on all dynamic strings.
 */
export class HtmlReplayRenderer implements ReplayReportRenderer {
  readonly format = "html" as const;

  render(report: ReplayReport): string {
    const baselineCustomerCogs =
      report.baseline.cogsMicroUsd + report.baseline.unclassifiedMicroUsd;
    const fallbackLabel = escapeHtml(report.config.fallbackModel ?? "rate-card default");
    const observabilityLabel = escapeHtml(report.loops.observability);
    const disclaimerSafe = escapeHtml(report.disclaimer);

    const negativeTableRows =
      report.topNegativeMarginTenantMonths.length === 0
        ? `<tr><td colspan="7" class="muted">No negative-margin tenant-months observed.</td></tr>`
        : report.topNegativeMarginTenantMonths
            .map(
              (row) =>
                `<tr>` +
                `<td><code>${escapeHtml(row.tenantId)}</code></td>` +
                `<td>${escapeHtml(row.period)}</td>` +
                `<td class="num">${escapeHtml(formatUsd(row.revenueMicroUsd))}</td>` +
                `<td class="num danger">${escapeHtml(formatUsd(row.baselineCogsMicroUsd))}</td>` +
                `<td class="num danger">${escapeHtml(formatPct(row.baselineMarginPct))}</td>` +
                `<td class="num ok">${escapeHtml(formatUsd(row.projectedCogsMicroUsd))}</td>` +
                `<td class="num ok">${escapeHtml(formatPct(row.projectedMarginPct))}</td>` +
                `</tr>`,
            )
            .join("\n");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>MeterHold AI Gross-Margin &amp; Blast-Radius Autopsy</title>
  <style>
    :root {
      --bg: #f8fafc;
      --card: #ffffff;
      --ink: #0f172a;
      --muted: #475569;
      --border: #e2e8f0;
      --danger: #b91c1c;
      --ok: #047857;
      --accent: #1d4ed8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 20px;
      background: var(--bg);
      color: var(--ink);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      line-height: 1.5;
    }
    .container { max-width: 980px; margin: 0 auto; }
    header {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 24px 28px;
      margin-bottom: 20px;
    }
    h1 { margin: 0 0 6px; font-size: 1.55rem; letter-spacing: -0.02em; }
    h2 { margin: 0 0 14px; font-size: 1.08rem; letter-spacing: -0.01em; }
    .subtitle { margin: 0; color: var(--muted); font-size: 0.92rem; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 14px;
      margin-bottom: 20px;
    }
    .kpi {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
    }
    .kpi-label { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    .kpi-value { font-size: 1.55rem; font-weight: 700; margin: 6px 0 4px; }
    .kpi-sub { font-size: 0.82rem; color: var(--muted); }
    .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px 24px;
      margin-bottom: 20px;
    }
    .two-col {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
    }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { padding: 9px 10px; border-bottom: 1px solid var(--border); text-align: left; }
    th { font-weight: 600; color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.03em; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
    .danger { color: var(--danger); font-weight: 600; }
    .ok { color: var(--ok); font-weight: 600; }
    .accent { color: var(--accent); font-weight: 700; }
    .muted { color: var(--muted); }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.84em;
      background: #f1f5f9;
      padding: 2px 6px;
      border-radius: 4px;
    }
    .chart-svg { width: 100%; height: auto; display: block; }
    .svg-label { font-size: 12.5px; font-weight: 600; fill: #0f172a; }
    .svg-sub { font-size: 11px; fill: #64748b; }
    .svg-value { font-size: 12px; font-weight: 600; fill: #1e293b; }
    .disclaimer {
      font-size: 0.8rem;
      color: var(--muted);
      border-top: 1px solid var(--border);
      padding-top: 14px;
      margin-top: 12px;
    }
    @media (max-width: 780px) {
      .kpi-grid, .two-col { grid-template-columns: 1fr; }
    }
    @media print {
      body { background: #ffffff; padding: 0; }
      header, .kpi, .panel {
        break-inside: avoid;
        box-shadow: none;
        border-color: #cbd5e1;
      }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>MeterHold AI Gross-Margin &amp; Blast-Radius Autopsy</h1>
      <p class="subtitle">
        ${report.totalRecords} records analyzed (${report.skippedLines} skipped, ${report.outOfOrderTimestamps} out-of-order, ${report.unmappedSpendRecords} unmapped SKUs) ·
        ${report.baseline.activeTenantMonths} active tenant-months ·
        Seat Revenue ${escapeHtml(formatUsd(report.config.unitRevenueMicroUsd))} ·
        Hard Cap ${escapeHtml(formatUsd(report.config.capMicroUsd))} ·
        Soft-Warn ${report.config.softWarnPct}% ·
        Fallback <code>${fallbackLabel}</code>
      </p>
    </header>

    <section class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label">Baseline Gross Margin</div>
        <div class="kpi-value danger">${escapeHtml(formatPct(report.baseline.grossMarginPct))}</div>
        <div class="kpi-sub">${escapeHtml(formatUsd(baselineCustomerCogs))} COGS · ${report.baseline.negativeMarginTenantMonths} Underwater Seats</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Protected Gross Margin</div>
        <div class="kpi-value ok">${escapeHtml(formatPct(report.projected.grossMarginPct))}</div>
        <div class="kpi-sub">${escapeHtml(formatUsd(report.projected.protectedCogsMicroUsd))} Protected COGS</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Recoverable Margin</div>
        <div class="kpi-value accent">+${escapeHtml(formatUsd(report.projected.recoverableMarginMicroUsd))}</div>
        <div class="kpi-sub">Pre-authorized before provider egress</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">In-Account Interventions</div>
        <div class="kpi-value">${report.projected.downgradedCalls + report.projected.salvagedLoops + report.projected.suppressedRetryCalls + report.projected.monthlyCapDenials}</div>
        <div class="kpi-sub">${report.projected.downgradedCalls} tier-downs · ${report.projected.salvagedLoops} salvaged loops · ${report.projected.suppressedRetryCalls} retries blocked</div>
      </div>
    </section>

    <section class="panel">
      <h2>Customer COGS &amp; Gross-Margin Impact</h2>
      ${buildCogsComparisonSvg(report)}
    </section>

    <section class="panel">
      <h2>Top Negative-Margin Tenant-Months (Red = Baseline COGS, Green = Protected COGS, Dashed = Seat Revenue)</h2>
      ${buildBleederTenantsSvg(report)}
    </section>

    <section class="two-col">
      <div class="panel">
        <h2>GAAP Spend Reconciliation</h2>
        <table>
          <thead>
            <tr><th>Category</th><th class="num">Baseline Spend</th><th>Margin Scope</th></tr>
          </thead>
          <tbody>
            <tr><td>Customer COGS</td><td class="num">${escapeHtml(formatUsd(report.baseline.cogsMicroUsd))}</td><td>Customer COGS</td></tr>
            <tr><td>Unclassified</td><td class="num">${escapeHtml(formatUsd(report.baseline.unclassifiedMicroUsd))}</td><td>Customer COGS</td></tr>
            <tr><td>Internal R&amp;D (<code>R_AND_D</code>)</td><td class="num">${escapeHtml(formatUsd(report.baseline.rndMicroUsd))}</td><td class="muted">Excluded</td></tr>
            <tr><td>Internal Eval (<code>EVAL</code>)</td><td class="num">${escapeHtml(formatUsd(report.baseline.evalMicroUsd))}</td><td class="muted">Excluded</td></tr>
            <tr><td><strong>Total Provider Spend</strong></td><td class="num"><strong>${escapeHtml(formatUsd(report.baseline.totalMicroUsd))}</strong></td><td><strong>Reconciled</strong></td></tr>
          </tbody>
        </table>
      </div>
      <div class="panel">
        <h2>Blast-Radius &amp; Cliff Telemetry</h2>
        <table>
          <thead>
            <tr><th>Risk Vector</th><th class="num">Observed</th></tr>
          </thead>
          <tbody>
            <tr><td>Long-Context Cliffs (&gt;200K tokens)</td><td class="num">${report.longContextCliffs.calls} calls (${escapeHtml(formatUsd(report.longContextCliffs.baselineMicroUsd))})</td></tr>
            <tr><td>Loop Telemetry (<code>${observabilityLabel}</code>)</td><td class="num">${report.loops.clustersDetected} loop clusters</td></tr>
            <tr><td>Single-Shot Loop Salvages</td><td class="num">${report.projected.salvagedLoops} runs</td></tr>
            <tr><td>Suppressed Runaway Retries</td><td class="num">${report.projected.suppressedRetryCalls} calls</td></tr>
            <tr><td>Soft-Warn Model Tier-Downs</td><td class="num">${report.projected.downgradedCalls} calls</td></tr>
            <tr><td>Hard Monthly Cap Cutoffs</td><td class="num">${report.projected.monthlyCapDenials} calls</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel">
      <h2>Underwater Tenant-Month Detail</h2>
      <table>
        <thead>
          <tr>
            <th>Tenant</th>
            <th>Period</th>
            <th class="num">Seat Revenue</th>
            <th class="num">Baseline COGS</th>
            <th class="num">Baseline Margin</th>
            <th class="num">Protected COGS</th>
            <th class="num">Protected Margin</th>
          </tr>
        </thead>
        <tbody>
          ${negativeTableRows}
        </tbody>
      </table>
      <p class="disclaimer">${disclaimerSafe}</p>
    </section>
  </div>
</body>
</html>`;
  }
}

export function renderReplayMarkdown(report: ReplayReport): string {
  return new MarkdownReplayRenderer().render(report);
}

export function renderReplayHtml(report: ReplayReport): string {
  return new HtmlReplayRenderer().render(report);
}
