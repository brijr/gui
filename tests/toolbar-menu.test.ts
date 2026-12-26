import { expect, test } from 'bun:test'
import { toolbarMenuItems } from '../src/shared/toolbar-menu'

test("the toolbar's overflow menu takes well-formed items only", () => {
  const items = [
    { id: 'back', label: 'Back', shortcut: 'back', enabled: false },
    { type: 'separator' },
    { type: 'radio', id: 'viewport:mobile', label: 'Mobile', checked: true },
  ]
  expect(toolbarMenuItems(items)).toEqual([
    {
      type: 'normal',
      id: 'back',
      label: 'Back',
      shortcut: 'back',
      enabled: false,
      checked: undefined,
    },
    { type: 'separator' },
    {
      type: 'radio',
      id: 'viewport:mobile',
      label: 'Mobile',
      shortcut: undefined,
      enabled: undefined,
      checked: true,
    },
  ])
  const inner = { type: 'checkbox', id: 'viewport:pixel-10', label: 'Pixel 10', checked: true }
  const devices = { type: 'submenu', label: 'Devices', items: [inner] }
  expect(toolbarMenuItems([devices])).toEqual([
    { type: 'submenu', label: 'Devices', items: [expect.objectContaining(inner)] },
  ])
  // One deep, and as well-formed inside as out.
  expect(toolbarMenuItems([{ ...devices, items: [devices] }])).toBeNull()
  expect(toolbarMenuItems([{ ...devices, items: [{ label: 'No id' }] }])).toBeNull()
  expect(toolbarMenuItems([{ ...devices, label: '' }])).toBeNull()
  // A canvas frame's menu at its longest (MAX_VIEWPORT_PRESETS).
  expect(toolbarMenuItems(Array.from({ length: 33 }, () => ({ type: 'separator' })))).toHaveLength(
    33,
  )
  expect(toolbarMenuItems('nope')).toBeNull()
  expect(toolbarMenuItems([{ id: 'x', label: 'X', shortcut: 'notAShortcut' }])).toBeNull()
  expect(toolbarMenuItems([{ id: 'x', label: 'X', shortcut: 'toString' }])).toBeNull()
  expect(toolbarMenuItems([{ id: '', label: 'X' }])).toBeNull()
  expect(toolbarMenuItems([{ id: 'x', label: 'X', type: 'submenu' }])).toBeNull()
  expect(toolbarMenuItems(Array.from({ length: 40 }, () => ({ type: 'separator' })))).toBeNull()
})
