// A page of one's own in each kind of project: a heading, two texts that read the same, a list, and a part in its own file
const X = `data-x='id="item1"'`
const jsx = (imp, { key = true, words = '{ words }: { words: string }', say = '{words}' } = {}) => ({
  page: (pre = '', name = 'Page', wrap = '') => `${pre}import { Part } from '${imp}'

const things = ['First thing', 'Second thing']

export default function ${name}() {
  return (
    <main style={{ padding: '24px' }}>
      <h1 id="head">Fresh page heading</h1>
      <p id="one">Open all day</p>
      <p id="two">Open all day</p>
      <ul>
        {things.map((thing, i) => (
          <li ${key ? 'key={thing} ' : ''}id={'item' + i} ${X}>{thing}</li>
        ))}
      </ul>
      <Part words="Words from outside" />
    </main>
  )
}
${wrap}`,
  part: (pre = '') => `${pre}export function Part(${words}) {
  return (
    <section>
      <b id="inpart">Words in a part</b>
      <p id="fromprop">${say}</p>
    </section>
  )
}
`,
})
const react = jsx('./part'), up = jsx('../part'), solid = jsx('./part', { key: false, words: 'props: { words: string }', say: '{props.words}' })
const vue = (imp) => ({ page: `<script setup lang="ts">
${imp}
const things = ['First thing', 'Second thing']
</script>

<template>
  <main style="padding: 24px">
    <h1 id="head">Fresh page heading</h1>
    <p id="one">Open all day</p>
    <p id="two">Open all day</p>
    <ul>
      <li v-for="(thing, i) in things" :key="thing" :id="'item' + i" ${X}>{{ thing }}</li>
    </ul>
    <Part words="Words from outside" />
  </main>
</template>
`, part: `<script setup lang="ts">
defineProps<{ words: string }>()
</script>

<template>
  <section>
    <b id="inpart">Words in a part</b>
    <p id="fromprop">{{ words }}</p>
  </section>
</template>
` })
const svelte = (imp) => ({ page: `<script lang="ts">
  import Part from '${imp}'
  const things = ['First thing', 'Second thing']
</script>

<main style="padding: 24px">
  <h1 id="head">Fresh page heading</h1>
  <p id="one">Open all day</p>
  <p id="two">Open all day</p>
  <ul>
    {#each things as thing, i}
      <li id={'item' + i} ${X}>{thing}</li>
    {/each}
  </ul>
  <Part words="Words from outside" />
</main>
`, part: `<script lang="ts">
  let { words }: { words: string } = $props()
</script>

<section>
  <b id="inpart">Words in a part</b>
  <p id="fromprop">{words}</p>
</section>
` })
const of = (page, part, a, b) => ({ page, part, files: { [part]: b, [page]: a } })
const next = of('app/page.tsx', 'app/part.tsx', react.page(), react.part()), pages = of('pages/index.tsx', 'part.tsx', up.page(), up.part())
const vr = of('src/App.tsx', 'src/part.tsx', react.page('', 'App'), react.part()), vv = vue("import Part from './components/Part.vue'"), vVue = of('src/App.vue', 'src/components/Part.vue', vv.page, vv.part)
const vs = svelte('./lib/Part.svelte'), sk = svelte('../lib/Part.svelte'), kit = of('src/routes/+page.svelte', 'src/lib/Part.svelte', sk.page, sk.part), nv = vue(''), nx = of('app/app.vue', 'app/components/Part.vue', nv.page, nv.part)
const ex = of('src/app/index.tsx', 'src/part.tsx', `import { ScrollView, Text } from 'react-native'
import { Part } from '../part'

const things = ['First thing', 'Second thing']

export default function Home() {
  return (
    <ScrollView style={{ padding: 24 }}>
      <Text id="head">Fresh page heading</Text>
      <Text id="one">Open all day</Text>
      <Text id="two">Open all day</Text>
      {things.map((thing, i) => (
        <Text key={thing} id={'item' + i} aria-label='id="item1"'>{thing}</Text>
      ))}
      <Part words="Words from outside" />
    </ScrollView>
  )
}
`, `import { Text, View } from 'react-native'

export function Part({ words }: { words: string }) {
  return (
    <View>
      <Text id="inpart">Words in a part</Text>
      <Text id="fromprop">{words}</Text>
    </View>
  )
}
`)
const ng = { page: 'src/app/app.html', part: 'src/app/part.ts', files: { 'src/app/part.ts': `import { Component, input } from '@angular/core'

@Component({
  selector: 'app-part',
  template: \`
    <section>
      <b id="inpart">Words in a part</b>
      <p id="fromprop">{{ words() }}</p>
    </section>
  \`,
})
export class Part {
  words = input('')
}
`, 'src/app/app.ts': `import { Component } from '@angular/core'
import { Part } from './part'

@Component({ selector: 'app-root', imports: [Part], templateUrl: './app.html', styleUrl: './app.css' })
export class App {
  things = ['First thing', 'Second thing']
}
`, 'src/app/app.html': `<main style="padding: 24px">
  <h1 id="head">Fresh page heading</h1>
  <p id="one">Open all day</p>
  <p id="two">Open all day</p>
  <ul>
    @for (thing of things; track thing; let i = $index) {
      <li [id]="'item' + i" ${X}>{{ thing }}</li>
    }
  </ul>
  <app-part words="Words from outside" />
</main>
` } }
const ui = { ...of('src/App.tsx', 'src/part.tsx', `import MuiButton from '@mui/material/Button'
import { Button as AntButton } from 'antd'
import { Button as BaseButton } from '@base-ui/react/button'
import { motion } from 'framer-motion'
import { Camera } from 'lucide-react'
import { BrowserRouter, Link } from 'react-router-dom'
import { Part } from './part'

export default function App() {
  return (
    <BrowserRouter>
      <main style={{ padding: '24px' }}>
        <h1 id="head">Fresh page heading</h1>
        <p id="one">Open all day</p>
        <p id="two">Open all day</p>
        <p><MuiButton id="mui">From Material</MuiButton></p>
        <p><AntButton id="ant">From Antd</AntButton></p>
        <p><BaseButton id="base">From Base</BaseButton></p>
        <p><Link id="router" to="/there">From the router</Link></p>
        <motion.p id="motion">From motion</motion.p>
        <Camera id="icon" />
        <ul>
          {['First thing', 'Second thing'].map((thing, i) => (
            <li key={thing} id={'item' + i} ${X}>{thing}</li>
          ))}
        </ul>
        <Part words="Words from outside" />
      </main>
    </BrowserRouter>
  )
}
`, react.part()), kit: { mui: 'From Material', ant: 'From Antd', base: 'From Base', router: 'From the router', motion: 'From motion', icon: '' } }
const withLink = (o, imp, tag) => ({ ...o, kit: { lib: 'From a link' }, files: { ...o.files, [o.page]: (imp ? o.files[o.page].replace("import { Part }", imp + "\nimport { Part }") : o.files[o.page]).replace('      <ul>', `      ${tag}\n      <ul>`) } })
export const OWN = {
  'vite-ui': ui, 'vite-ui18': ui,
  'next-client': of('app/page.tsx', 'app/part.tsx', react.page("'use client'\n"), react.part()),
  'expo-app': ex, 'expo-59': ex, angular: ng,
  'next-app': next, 'next-canary': next, 'pnpm-next': next, 'bun-next': next, 'next-pages': pages,
  'vite-react': vr, 'vite-beta': vr, 'pnpm-vite': vr, 'bun-vite': vr, 'yarn-vite': vr, lovable: vr, storybook: vr, 'vite-plus': undefined,
  'vite-react-js': undefined, 'vite-vue': vVue, 'vue-rc': vVue, 'create-vue': vVue, 'vite-svelte': of('src/App.svelte', 'src/lib/Part.svelte', vs.page, vs.part),
  'vite-solid': of('src/App.tsx', 'src/part.tsx', solid.page('', 'App'), solid.part()), 'vite-preact': of('src/app.tsx', 'src/part.tsx', react.page('', 'App').replace('export default function', 'export function'), react.part()),
  sveltekit: kit, 'sveltekit-demo': kit, nuxt: nx, 'nuxt-alpha': nx,
  astro: of('src/pages/index.astro', 'src/components/Part.astro', `---
import Part from '../components/Part.astro'
const things = ['First thing', 'Second thing']
---
<html lang="en">
  <head><meta charset="utf-8" /><title>Mine</title></head>
  <body style="padding: 24px">
    <h1 id="head">Fresh page heading</h1>
    <p id="one">Open all day</p>
    <p id="two">Open all day</p>
    <ul>
      {things.map((thing, i) => (
        <li id={'item' + i} ${X}>{thing}</li>
      ))}
    </ul>
    <Part words="Words from outside" />
  </body>
</html>
`, `---
const { words } = Astro.props
---
<section>
  <b id="inpart">Words in a part</b>
  <p id="fromprop">{words}</p>
</section>
`),
  'react-router': of('app/routes/home.tsx', 'app/part.tsx', up.page('', 'Home'), up.part()),
  tanstack: of('src/routes/index.tsx', 'src/part.tsx', up.page("import { createFileRoute } from '@tanstack/react-router'\n", 'Home').replace('export default function Home', 'function Home') + "\nexport const Route = createFileRoute('/')({ component: Home })\n", up.part()),
  solidstart: of('src/routes/index.tsx', 'src/part.tsx', jsx('../part', { key: false }).page('', 'Home'), solid.part()),
  qwik: of('src/routes/index.tsx', 'src/part.tsx', `import { component$ } from '@builder.io/qwik'\n` + up.page('', 'Home').replace('export default function Home() {', 'export default component$(() => {').replace(/\n}\n$/, '\n})\n').replace("import { Part } from '../part'", "import { Part } from '../part'"), `import { component$ } from '@builder.io/qwik'\n\nexport const Part = component$((props: { words: string }) => {\n  return (\n    <section>\n      <b id="inpart">Words in a part</b>\n      <p id="fromprop">{props.words}</p>\n    </section>\n  )\n})\n`),
}
for (const n of ['next-app', 'next-client', 'next-pages']) OWN[n] = withLink(OWN[n], "import Link from 'next/link'", '<Link id="lib" href="/">From a link</Link>')
OWN.tanstack = withLink(OWN.tanstack, "import { Link } from '@tanstack/react-router'", '<Link id="lib" to="/">From a link</Link>')
OWN['react-router'] = withLink(OWN['react-router'], "import { Link } from 'react-router'", '<Link id="lib" to="/">From a link</Link>')
