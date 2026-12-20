let renderer;
function loadRenderer() {
  return renderer ??= import('/vendor/mermaid.min.js').then(() => {
    const mermaid = globalThis.mermaid;
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
    return mermaid;
  });
}

customElements.define('chronicle-mermaid', class extends HTMLElement {
  async connectedCallback() {
    const code = this.querySelector('pre > code');
    if (!code || this.rendering) return;
    this.rendering = true;
    try {
      const mermaid = await loadRenderer();
      if (!this.isConnected) return;
      const { svg, width } = await mermaid.render('diagram', code.textContent);
      // Keep the SVG isolated from the page and its other diagrams.
      const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      try {
        const image = new Image();
        image.width = Math.ceil(width);
        image.alt = code.textContent;
        image.src = url;
        await image.decode();
        this.replaceChildren(image);
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {
      code.parentElement.title = 'Mermaid 图表渲染失败，已保留源码';
    } finally {
      this.rendering = false;
    }
  }
});
