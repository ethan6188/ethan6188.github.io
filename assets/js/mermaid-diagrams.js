(async () => {
  const mermaid = window.mermaid;
  if (!mermaid) return;

  const ink = '#123651';
  const accent = '#63E6CC';
  const paper = '#F5FBFF';
  const font = '-apple-system, BlinkMacSystemFont, Helvetica Neue, PingFang SC, Microsoft YaHei, sans-serif';
  const svgNamespace = 'http://www.w3.org/2000/svg';

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'base',
    fontFamily: font,
    themeVariables: {
      fontSize: '21px', fontFamily: font, primaryColor: paper,
      primaryTextColor: ink, primaryBorderColor: ink, lineColor: ink,
      secondaryColor: accent, tertiaryColor: paper,
    },
    flowchart: { htmlLabels: false, curve: 'basis', nodeSpacing: 32, rankSpacing: 42, padding: 12 },
    sequence: {
      mirrorActors: false, width: 142, height: 50, actorMargin: 65,
      actorFontSize: 21, messageFontSize: 20, noteFontSize: 19,
      messageMargin: 36, noteMargin: 14, diagramMarginX: 20, diagramMarginY: 18,
    },
  });

  function styleDesktopDiagram(svg, sequence) {
    const svgStyle = svg.querySelector('style');
    const rules = [
      ['text,tspan', `font-family:${font};fill:${ink};font-weight:520;font-size:${sequence ? 20 : 21}px`],
      ['.node rect,rect.actor,.node polygon', `fill:${paper};stroke:${ink};stroke-width:1.7`],
      ['.node rect,rect.actor,rect.note', 'rx:10px;ry:10px'],
      ['.node.main rect,rect.actor', `fill:${ink}`],
      ['.main text,.main tspan,text.actor,text.actor tspan', `fill:${paper};font-weight:650`],
      ['text.actor', 'stroke:none;text-anchor:middle'],
      ['.focus rect,rect.note,.activation0', `fill:${accent};stroke:${accent}`],
      ['.focus text,.focus tspan,.noteText tspan', 'font-weight:670'],
      ['.flowchart-link,.messageLine0,.messageLine1,.actor-line', `stroke:${ink};stroke-width:1.8;fill:none`],
      ['.actor-line', 'stroke-dasharray:4 6;stroke-width:1.2'],
      ['.edge-pattern-dotted,.messageLine1', 'stroke-dasharray:5 5'],
      ['.edgeLabel rect,.labelBkg,path.background', `fill:${paper};background:${paper}`],
      ['.edgeLabel text,.edgeLabel tspan', 'font-size:18px'],
      ['marker path,marker polygon', `fill:${ink};stroke:${ink}`],
      ['.label-container', 'stroke-linejoin:round'],
      ['.messageText', `paint-order:stroke;stroke:${paper};stroke-width:6;stroke-linejoin:round`],
      ['.node .label rect', 'display:none'],
    ];

    for (const element of svg.querySelectorAll('*')) {
      for (const attr of ['style', 'fill', 'stroke', 'color', 'opacity', 'font-family', 'font-size', 'stroke-width', 'fill-opacity']) {
        element.removeAttribute(attr);
      }
    }

    svgStyle.textContent = rules.map(([selectors, declarations]) => {
      const scoped = selectors.split(',').map(selector => `#${svg.id} ${selector}`);
      return `${scoped.join(',')}{${declarations}}`;
    }).join('\n');

    for (const shape of svg.querySelectorAll('.node .label-container')) {
      const rect = document.createElementNS(svgNamespace, 'rect');
      const box = shape.getBBox();
      for (const attr of ['x', 'y', 'width', 'height']) rect.setAttribute(attr, box[attr]);
      shape.replaceWith(rect);
    }

    for (const label of svg.querySelectorAll('foreignObject')) {
      const text = document.createElementNS(svgNamespace, 'text');
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('x', Number(label.getAttribute('width')) / 2);
      text.setAttribute('y', Number(label.getAttribute('height')) / 2 + 7);
      text.textContent = label.textContent;
      label.replaceWith(text);
    }

    if (sequence) {
      const messages = svg.querySelectorAll('.messageLine0,.messageLine1');
      const end = Math.max(...Array.from(messages, line => Number(line.getAttribute('y2'))));
      svg.querySelectorAll('.actor-line').forEach(line => line.setAttribute('y2', end + 18));
    }

    const box = svg.getBBox();
    const frame = { x: box.x - 24, y: box.y - 24, width: box.width + 48, height: box.height + 48 };
    const background = document.createElementNS(svgNamespace, 'rect');
    for (const [name, value] of Object.entries({ ...frame, fill: paper, rx: 12 })) {
      background.setAttribute(name, value);
    }
    svg.prepend(background);
    svg.setAttribute('viewBox', [frame.x, frame.y, frame.width, frame.height].join(' '));
    svg.setAttribute('width', '720');
    svg.setAttribute('height', Math.round(720 * frame.height / frame.width));
    svg.style.maxWidth = '100%';
  }

  const blocks = document.querySelectorAll('pre[data-mermaid-diagram]');
  for (const [index, block] of blocks.entries()) {
    const source = block.querySelector('code').textContent.trim();
    let diagram;
    try {
      const { svg } = await mermaid.render(`blog-mermaid-${index}`, source);
      const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
      if (parsed.documentElement.localName !== 'svg') throw new Error('Invalid Mermaid SVG');
      diagram = document.importNode(parsed.documentElement, true);
      diagram.style.visibility = 'hidden';
      diagram.style.position = 'absolute';
      block.before(diagram);
      if (block.classList.contains('cpmo-diagram')) {
        styleDesktopDiagram(diagram, source.startsWith('sequenceDiagram'));
      }
      diagram.style.removeProperty('visibility');
      diagram.style.removeProperty('position');
      diagram.style.display = 'block';
      diagram.style.margin = '0 auto var(--content-gap)';
      diagram.style.height = 'auto';
      block.remove();
    } catch (error) {
      if (diagram) diagram.remove();
      console.error('Could not render Mermaid diagram', error);
    }
  }
})();
