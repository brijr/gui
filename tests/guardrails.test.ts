import { describe, expect, test } from 'bun:test'
import { check, rules } from '../scripts/guardrails'

/** A path each rule looks at */
const PLACES = ['src/main/a.ts', 'src/renderer/src/a.tsx', 'src/shared/a.ts']
const placeOf = (files: RegExp) => PLACES.find((path) => files.test(path)) ?? ''

for (const rule of rules) {
  describe(rule.name, () => {
    const path = placeOf(rule.files)
    const found = (code: string) => check(path, code, [rule])
    test.each(rule.bad)('reports %s', (code) => {
      expect(found(code).map((finding) => finding.rule)).toContain(rule.name)
    })
    test.each(rule.good)('leaves %s', (code) => {
      expect(found(code)).toEqual([])
    })
  })
}

describe('guard-ok', () => {
  const bad = `const a = "It's gone"`
  const path = 'src/shared/a.ts'

  test('excuses the line under it, with a reason', () => {
    expect(check(path, `// guard-ok curly-quotes: quoted from git\n${bad}`)).toEqual([])
  })

  test('needs a reason', () => {
    expect(check(path, `// guard-ok curly-quotes\n${bad}`)).toHaveLength(1)
  })

  test('excuses only its own rule', () => {
    expect(check(path, `// guard-ok checked-json: no\n${bad}`)).toHaveLength(2)
  })

  test('fails once nothing needs it', () => {
    expect(check(path, `// guard-ok curly-quotes: gone\nconst a = 1`)[0]?.message).toContain(
      'remove it',
    )
  })

  test('must name a rule', () => {
    expect(check(path, '// guard-ok no-such-rule: why')[0]?.message).toContain('No rule')
  })
})
