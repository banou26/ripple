import type { PeerInfo } from 'libtorrent-wasm'
import type { PeerCountryCluster, PeerGeoIndex } from '../torrent/peer-geo'

import { css } from '@emotion/react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useIntl } from 'react-intl'

import {
  BORDER, BORDER_STRONG, EMPHASIS, FOCUS_RING, STATE_DOWN, STATE_UP, SUNKEN_BG, TEXT, TEXT_MUTED, tint,
} from '../theme'
import { clusterPeersByCountry, countryName, loadPeerGeo } from '../torrent/peer-geo'
import { speed } from './torrent-format'

const DEG = Math.PI / 180
const MAX_PITCH = 1.15
const AUTO_ROTATE_RAD_S = 0.12
const KEY_STEP_RAD = 0.2
const DRAG_THRESHOLD_PX = 5
const GRATICULE_LATS = [-60, -30, 0, 30, 60]
const GRATICULE_LONS = [-150, -120, -90, -60, -30, 0, 30, 60, 90, 120, 150, 180]

type ProjectedCluster = {
  cluster: PeerCountryCluster
  sx: number
  sy: number
  z: number
  r: number
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

const markerRadius = (count: number) => Math.min(8, 3.5 + Math.log2(count + 1) * 1.4)

const project = (
  x: number,
  y: number,
  z: number,
  sinYaw: number,
  cosYaw: number,
  sinPitch: number,
  cosPitch: number,
): [number, number, number] => {
  const x1 = x * cosYaw - z * sinYaw
  const z1 = x * sinYaw + z * cosYaw
  const y2 = y * cosPitch - z1 * sinPitch
  const z2 = y * sinPitch + z1 * cosPitch
  return [x1, y2, z2]
}

const globeStyle = css`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  min-width: 0;

  .canvas-box {
    width: 100%;
    max-width: 248px;
    aspect-ratio: 1;
    position: relative;
  }

  canvas {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: 50%;
    cursor: grab;
    touch-action: none;

    &:active {
      cursor: grabbing;
    }

    &:focus-visible {
      outline: none;
      box-shadow: 0 0 0 2px ${FOCUS_RING};
    }
  }

  .readout {
    width: 100%;
    min-height: 1.4em;
    text-align: center;
    font-size: 0.72rem;
    line-height: 1.35;
    color: ${TEXT_MUTED};
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;

    strong {
      color: ${TEXT};
      font-weight: 600;
    }
  }
`

const prefersReducedMotion = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false

export const PeerGlobe = ({ peers }: { peers: readonly PeerInfo[] }) => {
  const intl = useIntl()
  const [index, setIndex] = useState<PeerGeoIndex | null>(null)
  const [hoveredCode, setHoveredCode] = useState<string | null>(null)
  const [selectedCode, setSelectedCode] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [userMoved, setUserMoved] = useState(false)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef({ yaw: 0, pitch: 0.35 })
  const hasFocusedRef = useRef(false)
  const dragRef = useRef<{ pointerId: number, x: number, y: number, moved: boolean, yaw: number, pitch: number } | null>(null)
  const projectedRef = useRef<ProjectedCluster[]>([])
  const sizeRef = useRef(220)

  useEffect(() => {
    let active = true
    void loadPeerGeo().then((loaded) => {
      if (active) setIndex(loaded)
    }).catch(() => {})
    return () => { active = false }
  }, [])

  const { clusters, mappedPeers } = useMemo(
    () => (index ? clusterPeersByCountry(peers, index) : { clusters: [], mappedPeers: 0 }),
    [peers, index],
  )

  const focusBusiest = useCallback((list: readonly PeerCountryCluster[]) => {
    const first = list[0]
    if (!first) return
    viewRef.current = {
      yaw: first.lon * DEG,
      pitch: clamp(first.lat * DEG, -MAX_PITCH, MAX_PITCH),
    }
  }, [])

  useEffect(() => {
    if (!hasFocusedRef.current && clusters.length > 0) {
      hasFocusedRef.current = true
      focusBusiest(clusters)
    }
  }, [clusters, focusBusiest])

  const activeCluster = useMemo(() => {
    const target = hoveredCode ?? selectedCode
    return target ? clusters.find((c) => c.code === target) ?? null : null
  }, [clusters, hoveredCode, selectedCode])

  const activeCode = activeCluster?.code ?? null

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const cssSize = Math.max(120, sizeRef.current)
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const pixelSize = Math.round(cssSize * dpr)
    if (canvas.width !== pixelSize || canvas.height !== pixelSize) {
      canvas.width = pixelSize
      canvas.height = pixelSize
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, cssSize, cssSize)

    const cx = cssSize / 2
    const cy = cssSize / 2
    const radius = cssSize / 2 - 4
    const { yaw, pitch } = viewRef.current
    const sinYaw = Math.sin(yaw)
    const cosYaw = Math.cos(yaw)
    const sinPitch = Math.sin(pitch)
    const cosPitch = Math.cos(pitch)

    canvas.dataset.yaw = yaw.toFixed(3)

    // Sphere fill and crisp border
    ctx.beginPath()
    ctx.arc(cx, cy, radius, 0, Math.PI * 2)
    ctx.fillStyle = SUNKEN_BG
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = BORDER_STRONG
    ctx.stroke()

    // Clip interior geometry to the sphere edge
    ctx.save()
    ctx.beginPath()
    ctx.arc(cx, cy, radius - 0.5, 0, Math.PI * 2)
    ctx.clip()

    // Front-hemisphere latitude and longitude graticule
    ctx.lineWidth = 0.75
    ctx.strokeStyle = BORDER
    for (const latDeg of GRATICULE_LATS) {
      const lat = latDeg * DEG
      const cosLat = Math.cos(lat)
      const y = Math.sin(lat)
      ctx.beginPath()
      let pen = false
      for (let lonDeg = -180; lonDeg <= 180; lonDeg += 6) {
        const lon = lonDeg * DEG
        const [px, py, pz] = project(cosLat * Math.sin(lon), y, cosLat * Math.cos(lon), sinYaw, cosYaw, sinPitch, cosPitch)
        if (pz > 0) {
          const sx = cx + px * radius
          const sy = cy - py * radius
          if (!pen) { ctx.moveTo(sx, sy); pen = true }
          else ctx.lineTo(sx, sy)
        } else {
          pen = false
        }
      }
      ctx.stroke()
    }
    for (const lonDeg of GRATICULE_LONS) {
      const lon = lonDeg * DEG
      const sinLon = Math.sin(lon)
      const cosLon = Math.cos(lon)
      ctx.beginPath()
      let pen = false
      for (let latDeg = -84; latDeg <= 84; latDeg += 6) {
        const lat = latDeg * DEG
        const cosLat = Math.cos(lat)
        const [px, py, pz] = project(cosLat * sinLon, Math.sin(lat), cosLat * cosLon, sinYaw, cosYaw, sinPitch, cosPitch)
        if (pz > 0) {
          const sx = cx + px * radius
          const sy = cy - py * radius
          if (!pen) { ctx.moveTo(sx, sy); pen = true }
          else ctx.lineTo(sx, sy)
        } else {
          pen = false
        }
      }
      ctx.stroke()
    }

    // Land dot grid
    if (index) {
      const dots = index.landDots
      for (let i = 0; i < dots.length; i += 3) {
        const [px, py, pz] = project(dots[i] ?? 0, dots[i + 1] ?? 0, dots[i + 2] ?? 0, sinYaw, cosYaw, sinPitch, cosPitch)
        if (pz <= 0) continue
        ctx.fillStyle = tint(TEXT_MUTED, 0.25 + 0.45 * pz)
        const sx = cx + px * radius
        const sy = cy - py * radius
        const dotR = pz > 0.55 ? 1.15 : 0.9
        ctx.fillRect(sx - dotR / 2, sy - dotR / 2, dotR, dotR)
      }
    }

    // Project peer country clusters
    const projected: ProjectedCluster[] = clusters.map((cluster) => {
      const [px, py, pz] = project(cluster.x, cluster.y, cluster.z, sinYaw, cosYaw, sinPitch, cosPitch)
      return {
        cluster,
        sx: cx + px * radius,
        sy: cy - py * radius,
        z: pz,
        r: markerRadius(cluster.count),
      }
    })
    projectedRef.current = projected

    // Far-side rings
    ctx.lineWidth = 1
    ctx.strokeStyle = BORDER_STRONG
    for (const item of projected) {
      if (item.z > 0) continue
      ctx.beginPath()
      ctx.arc(item.sx, item.sy, Math.max(2, item.r * 0.65), 0, Math.PI * 2)
      ctx.stroke()
    }

    // Front-side markers drawn back-to-front
    const front = projected.filter((item) => item.z > 0).sort((a, b) => a.z - b.z)
    for (const item of front) {
      const { cluster, sx, sy, r } = item
      const color = cluster.downloadRate > 0 ? STATE_DOWN : cluster.uploadRate > 0 ? STATE_UP : EMPHASIS
      ctx.beginPath()
      ctx.arc(sx, sy, r, 0, Math.PI * 2)
      ctx.fillStyle = color
      ctx.fill()
      ctx.lineWidth = 1
      ctx.strokeStyle = SUNKEN_BG
      ctx.stroke()
      if (cluster.code === activeCode) {
        ctx.beginPath()
        ctx.arc(sx, sy, r + 3, 0, Math.PI * 2)
        ctx.lineWidth = 1.5
        ctx.strokeStyle = FOCUS_RING
        ctx.stroke()
      }
    }

    ctx.restore()
  }, [index, clusters, activeCode])

  const drawRef = useRef(draw)
  drawRef.current = draw

  useEffect(() => {
    draw()
  }, [draw])

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const update = () => {
      const next = Math.round(box.clientWidth)
      if (next > 0) sizeRef.current = next
      drawRef.current()
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(box)
    return () => observer.disconnect()
  }, [])

  // Gentle idle spin only while unhovered, unselected, dragging off, user has not rotated, visible, and motion allowed
  useEffect(() => {
    if (!clusters.length || dragging || userMoved || hoveredCode || selectedCode || prefersReducedMotion()) return
    let raf = 0
    let last = performance.now()
    const step = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000))
      last = now
      if (document.visibilityState === 'visible') {
        viewRef.current.yaw += dt * AUTO_ROTATE_RAD_S
        draw()
      }
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [clusters.length, dragging, userMoved, hoveredCode, selectedCode, draw])

  const hitTest = (clientX: number, clientY: number): PeerCountryCluster | null => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    const cssSize = Math.max(120, sizeRef.current)
    const x = (clientX - rect.left) * (cssSize / Math.max(1, rect.width))
    const y = (clientY - rect.top) * (cssSize / Math.max(1, rect.height))
    let best: ProjectedCluster | null = null
    let bestDist = Infinity
    for (const item of projectedRef.current) {
      if (item.z <= 0) continue
      const dx = item.sx - x
      const dy = item.sy - y
      const dist = Math.hypot(dx, dy)
      const threshold = Math.max(12, item.r + 6)
      if (dist <= threshold && dist < bestDist) {
        best = item
        bestDist = dist
      }
    }
    return best?.cluster ?? null
  }

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch {}
    dragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      moved: false,
      yaw: viewRef.current.yaw,
      pitch: viewRef.current.pitch,
    }
    setDragging(true)
  }

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (drag && drag.pointerId === event.pointerId) {
      const dx = event.clientX - drag.x
      const dy = event.clientY - drag.y
      if (!drag.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
        drag.moved = true
        setUserMoved(true)
      }
      if (!drag.moved) return
      const sens = Math.PI / Math.max(120, sizeRef.current)
      viewRef.current = {
        yaw: drag.yaw - dx * sens,
        pitch: clamp(drag.pitch + dy * sens, -MAX_PITCH, MAX_PITCH),
      }
      draw()
      return
    }
    const hit = hitTest(event.clientX, event.clientY)
    setHoveredCode(hit?.code ?? null)
  }

  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch {}
    dragRef.current = null
    setDragging(false)
    if (!drag.moved) {
      const hit = hitTest(event.clientX, event.clientY)
      setSelectedCode((prev) => (hit ? (prev === hit.code ? null : hit.code) : null))
    }
  }

  const onPointerCancel = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch {}
    dragRef.current = null
    setDragging(false)
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      setUserMoved(true)
      viewRef.current.yaw -= KEY_STEP_RAD
      draw()
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      setUserMoved(true)
      viewRef.current.yaw += KEY_STEP_RAD
      draw()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setUserMoved(true)
      viewRef.current.pitch = clamp(viewRef.current.pitch + KEY_STEP_RAD, -MAX_PITCH, MAX_PITCH)
      draw()
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      setUserMoved(true)
      viewRef.current.pitch = clamp(viewRef.current.pitch - KEY_STEP_RAD, -MAX_PITCH, MAX_PITCH)
      draw()
    } else if (event.key === 'Home') {
      event.preventDefault()
      setUserMoved(false)
      focusBusiest(clusters)
      draw()
    }
  }

  const peersText = (count: number) =>
    intl.formatMessage({ id: '{count, plural, one {{count} peer} other {{count} peers}}', defaultMessage: '{count, plural, one {{count} peer} other {{count} peers}}' }, { count })

  const countriesText = (count: number) =>
    intl.formatMessage({ id: '{count, plural, one {{count} country} other {{count} countries}}', defaultMessage: '{count, plural, one {{count} country} other {{count} countries}}' }, { count })

  const label = intl.formatMessage({ id: 'Peer globe', defaultMessage: 'Peer globe' })

  return (
    <div
      css={globeStyle}
      data-peer-globe=""
      data-loaded={index ? 'true' : 'false'}
      data-mapped-peers={mappedPeers}
      data-countries={clusters.length}
      data-selected={activeCluster?.code ?? ''}
    >
      <div className="canvas-box" ref={boxRef}>
        <canvas
          ref={canvasRef}
          role="img"
          tabIndex={0}
          aria-label={label}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onPointerLeave={() => setHoveredCode(null)}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className="readout" aria-live="polite">
        {!index ? null : activeCluster ? (
          <>
            <strong>{countryName(activeCluster.code, intl.locale)}</strong>
            {' · '}
            {peersText(activeCluster.count)}
            {activeCluster.downloadRate > 0 ? ` · ↓${speed(activeCluster.downloadRate)}` : ''}
            {activeCluster.uploadRate > 0 ? ` · ↑${speed(activeCluster.uploadRate)}` : ''}
          </>
        ) : clusters.length > 0 ? (
          <>
            {peersText(mappedPeers)}
            {' · '}
            {countriesText(clusters.length)}
          </>
        ) : (
          intl.formatMessage({ id: 'No public locations', defaultMessage: 'No public locations' })
        )}
      </div>
    </div>
  )
}
