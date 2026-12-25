import type { TabKind } from '../../../shared/types'
import { cn } from './cn'
import { Folder, Globe, type IconComponent, Plus, Shapes } from './icons'

const ICONS: Record<TabKind, IconComponent> = {
  project: Folder,
  canvas: Shapes,
  remote: Globe,
  new: Plus,
}

/** The icon telling projects, canvases, remote previews and new tabs apart in the tab strip. */
export function KindIcon({ kind, className }: { kind: TabKind; className?: string }) {
  const Icon = ICONS[kind]
  return <Icon aria-hidden="true" className={cn('size-3.5 shrink-0', className)} />
}
