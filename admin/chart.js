import Plotly from 'npm:plotly.js-basic-dist-min@4.3.1';

const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
window.addEventListener('message', async ({ source, data }) => {
  if (source !== parent || data?.type !== 'admin-chart') return;
  const { id, kind, labels, values } = data;
  try {
    if (!['timeline', 'bars'].includes(kind) || !Array.isArray(labels) || !Array.isArray(values) || labels.length !== values.length || labels.length > 2000 || !labels.every(x => typeof x === 'string') || !values.every(x => Number.isFinite(x) && x >= 0)) throw new Error('Invalid chart data');
    const horizontal = kind === 'bars';
    const names = labels.map(escape);
    const max = Math.max(0, ...values);
    const counts = max === 0 ? { rangemode: 'tozero', dtick: 1, range: [0, 1] } : { rangemode: 'tozero', ...(max <= 10 ? { dtick: 1 } : { tickformat: ',d' }) };
    const margin = (isNarrow) => ({ t: 24, r: isNarrow ? 16 : 24, b: 44, l: horizontal ? (isNarrow ? 96 : 140) : (isNarrow ? 40 : 54) });
    let narrow = document.body.clientWidth > 0 && document.body.clientWidth < 520;
    await Plotly.react('chart', [{
      type: horizontal ? 'bar' : 'scatter', orientation: horizontal ? 'h' : undefined,
      x: horizontal ? values : names, y: horizontal ? names : values,
      mode: 'lines+markers', line: { color: '#297ba6', width: 3 }, marker: { color: '#297ba6' },
      hovertemplate: horizontal ? '%{y}: %{x}<extra></extra>' : '%{x}: %{y}<extra></extra>',
    }], {
      margin: margin(narrow),
      font: { family: 'system-ui, sans-serif', color: '#202c35' },
      xaxis: horizontal ? counts : { type: 'date' },
      yaxis: horizontal ? { autorange: 'reversed', automargin: true } : counts,
      paper_bgcolor: '#ffffff', plot_bgcolor: '#ffffff', showlegend: false,
    }, { responsive: true, displaylogo: false, modeBarButtonsToRemove: ['toImage', 'sendDataToCloud'] });
    new ResizeObserver(async () => {
      if (!document.body.clientWidth || !document.body.clientHeight) return;
      const next = document.body.clientWidth < 520;
      if (next !== narrow) {
        narrow = next;
        await Plotly.relayout('chart', { margin: margin(narrow) });
      }
      Plotly.Plots.resize('chart');
    }).observe(document.body);
    parent.postMessage({ type: 'admin-chart-result', id }, '*');
  } catch (error) {
    parent.postMessage({ type: 'admin-chart-result', id, error: error.message }, '*');
  }
});
