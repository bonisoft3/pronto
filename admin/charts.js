export function chart(target, title, kind, labels, values) {
  const frame = document.createElement('iframe');
  frame.title = title; frame.className = 'chart'; frame.setAttribute('sandbox', 'allow-scripts');
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timeout); window.removeEventListener('message', receive);
      if (error) { frame.remove(); reject(error); } else resolve();
    };
    const receive = ({ source, data }) => {
      if (source !== frame.contentWindow || data?.type !== 'admin-chart-result' || data.id !== id) return;
      finish(data.error ? new Error(data.error) : null);
    };
    const timeout = setTimeout(() => finish(new Error('Analytics chart did not load.')), 15000);
    window.addEventListener('message', receive);
    frame.addEventListener('load', () => frame.contentWindow.postMessage({ type: 'admin-chart', id, kind, labels, values }, '*'), { once: true });
    frame.src = new URL('./chart.html', import.meta.url).href;
    target.prepend(frame);
  });
}
