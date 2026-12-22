import { useEffect, useRef, useState } from 'react'
import { formatDuration } from '../../../shared/path-attachments'
import type { PathAttachmentKind } from '../../../shared/types'
import { cn } from '../lib/cn'
import { FileText, Folder, Pause, Play, Volume2, X } from '../lib/icons'
import { Card } from '../lib/surface'
import { IconButton, PRESS, TIGHT_HIT_AREA } from '../lib/ui'
import { fileSize, shortName } from './images'

/** Currently playing audio attachment so starting another pauses the previous one. */
let activeAudio: HTMLAudioElement | null = null

/** Subtle placeholder waveform while an audio clip's real peaks decode. */
const FALLBACK_PEAKS = [
  0.15, 0.25, 0.18, 0.22, 0.35, 0.65, 0.9, 0.78, 0.6, 0.45, 0.25, 0.2, 0.3, 0.55, 0.42, 0.28, 0.18,
  0.38, 0.62, 0.82, 0.54, 0.32, 0.22, 0.48, 0.35, 0.2, 0.15, 0.15,
]

/** A local file, folder, or audio attachment rendered in the composer and sent as its path. */
export interface DraftPathAttachment {
  id: string
  path: string
  name: string
  kind: PathAttachmentKind
  size?: number
  mimeType?: string
  /** Object URL for in-composer audio playback; revoked on remove or clear. */
  audioUrl?: string
  /** Normalized [0.12..1] waveform bar peaks decoded from the audio clip. */
  peaks?: number[]
}

/** Compact 32px chip for a file or folder path attached to the composer. */
export function PathAttachmentChip({
  item,
  onRemove,
  className,
}: {
  item: DraftPathAttachment
  onRemove?: () => void
  className?: string
}) {
  const Icon = item.kind === 'folder' ? Folder : item.kind === 'audio' ? Volume2 : FileText
  const detail =
    item.size !== undefined && item.kind !== 'folder'
      ? `${item.name} · ${fileSize(item.size)}\n${item.path}`
      : item.path
  return (
    <Card
      tone="inset"
      padding="none"
      title={detail}
      className={cn(
        'inline-flex h-8 w-[132px] max-w-full items-center gap-1.5 pl-2',
        onRemove ? 'pr-1' : 'pr-2',
        className,
      )}
    >
      <Icon className="size-3.5 shrink-0 text-subtle" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-small text-fg">{shortName(item.name)}</span>
      {onRemove && (
        <IconButton
          size="sm"
          className={TIGHT_HIT_AREA}
          icon={X}
          label={`Remove ${item.name}`}
          onClick={onRemove}
        />
      )}
    </Card>
  )
}

/**
 * Compact 32px inline audio pill matching Gui's quiet aesthetic:
 * play/pause toggle, clickable waveform visualizer, elapsed/total time, and remove button.
 */
export function AudioAttachmentCard({
  item,
  onRemove,
  className,
}: {
  item: DraftPathAttachment
  onRemove?: () => void
  className?: string
}) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [current, setCurrent] = useState(0)
  const [duration, setDuration] = useState(0)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    return () => {
      const audio = audioRef.current
      if (audio) {
        audio.pause()
        if (activeAudio === audio) activeAudio = null
      }
    }
  }, [])

  if (!item.audioUrl || failed) {
    return <PathAttachmentChip item={item} onRemove={onRemove} className={className} />
  }

  const togglePlay = () => {
    const audio = audioRef.current
    if (!audio) return
    if (audio.paused) {
      if (activeAudio && activeAudio !== audio) activeAudio.pause()
      void audio.play().catch(() => setFailed(true))
    } else {
      audio.pause()
    }
  }

  const seek = (seconds: number) => {
    const audio = audioRef.current
    if (!audio) return
    audio.currentTime = seconds
    setCurrent(seconds)
  }

  const peaks = item.peaks && item.peaks.length > 0 ? item.peaks : FALLBACK_PEAKS
  const fraction = duration > 0 ? Math.min(1, current / duration) : 0

  return (
    <Card
      tone="inset"
      padding="none"
      title={`${item.name}\n${item.path}`}
      className={cn(
        'inline-flex h-8 w-[270px] max-w-full items-center gap-2 pl-1.5',
        onRemove ? 'pr-1' : 'pr-2.5',
        className,
      )}
    >
      {/* biome-ignore lint/a11y/useMediaCaption: User-attached local audio files carry no caption tracks. */}
      <audio
        ref={audioRef}
        src={item.audioUrl}
        preload="metadata"
        onLoadedMetadata={(event) => {
          const next = event.currentTarget.duration
          if (Number.isFinite(next) && next > 0) setDuration(next)
        }}
        onTimeUpdate={(event) => setCurrent(event.currentTarget.currentTime)}
        onPlay={() => {
          activeAudio = audioRef.current
          setPlaying(true)
        }}
        onPause={() => {
          if (activeAudio === audioRef.current) activeAudio = null
          setPlaying(false)
        }}
        onEnded={() => {
          if (activeAudio === audioRef.current) activeAudio = null
          setPlaying(false)
          setCurrent(0)
        }}
        onError={() => setFailed(true)}
      />
      <button
        type="button"
        aria-label={playing ? `Pause ${item.name}` : `Play ${item.name}`}
        onClick={togglePlay}
        className={cn(
          'flex size-5 shrink-0 items-center justify-center rounded-sm text-muted transition-[background-color,color,opacity] hover:bg-hover hover:text-fg',
          PRESS,
        )}
      >
        {playing ? (
          <Pause className="size-3" aria-hidden="true" />
        ) : (
          <Play className="size-3 translate-x-px" aria-hidden="true" />
        )}
      </button>
      <div className="relative flex h-4 min-w-0 flex-1 items-center justify-between">
        {peaks.map((height, index) => {
          const played = duration > 0 && (index + 0.5) / peaks.length <= fraction
          return (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: Fixed-length static waveform bars.
              key={index}
              aria-hidden="true"
              style={{ height: `${Math.round(height * 14)}px` }}
              className={cn(
                'w-[2px] shrink-0 rounded-full transition-colors duration-75',
                played ? 'bg-fg' : 'bg-subtle/60',
              )}
            />
          )
        })}
        <input
          type="range"
          min={0}
          max={duration || 1}
          step={0.05}
          value={Math.min(current, duration || 1)}
          disabled={duration <= 0}
          aria-label={`Seek ${item.name}`}
          onChange={(event) => seek(Number(event.target.value))}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
        />
      </div>
      <span className="shrink-0 text-caption text-muted tabular-nums">
        {formatDuration(current)} / {formatDuration(duration)}
      </span>
      {onRemove && (
        <IconButton
          size="sm"
          className={TIGHT_HIT_AREA}
          icon={X}
          label={`Remove ${item.name}`}
          onClick={() => {
            audioRef.current?.pause()
            onRemove()
          }}
        />
      )}
    </Card>
  )
}
