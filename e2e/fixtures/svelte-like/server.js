// Serves a page the way Svelte's and Preact's dev builds draw one: Svelte 5 keeps the place of
// each element on it, and Preact its tree of nodes on the container. No dependencies, so
// nothing needs installing.
const html = `<!doctype html>
<html lang="en">
  <head><title>Gui Svelte-like fixture</title></head>
  <body>
    <div id="app"></div>
    <div id="preact"></div>
    <script type="module">
      const draw = (tag, line, column, props, ...children) => {
        const el = Object.assign(document.createElement(tag), props)
        el.append(...children)
        const loc = { file: 'src/App.svelte', line, column }
        Object.defineProperty(el, '__svelte_meta', { value: { parent: null, loc } })
        return el
      }
      document.querySelector('#app').append(
        draw('main', 6, 0, {},
          draw('h1', 7, 2, { className: 'title' }, 'Gui Svelte-like fixture'),
          draw('p', 8, 2, { className: 'twin' }, 'Same words'),
          draw('p', 9, 2, { className: 'twin' }, 'Same words'),
        ),
      )
      const container = document.querySelector('#preact')
      const panel = Object.assign(document.createElement('aside'), { id: 'panel' })
      panel.append('Drawn by Preact')
      container.append(panel)
      const source = { fileName: ${JSON.stringify(`${import.meta.dir}/src/Panel.jsx`)}, lineNumber: 3, columnNumber: 10 }
      const node = { type: 'aside', __e: panel, __k: [{ type: null, __e: panel.firstChild }], __source: source }
      container.__k = { type: function Panel() {}, __e: panel, __k: [node] }
    </script>
  </body>
</html>`

const server = Bun.serve({
  port: 0,
  fetch: () => new Response(html, { headers: { 'content-type': 'text/html' } }),
})

console.log(`Local: ${server.url}`)
