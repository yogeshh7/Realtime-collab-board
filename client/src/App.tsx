import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import './App.css'
import './Landing.css'
import './Theme.css'

type Priority = 'Low' | 'Medium' | 'High'
type Domain = 'Product' | 'Design' | 'Engineering' | 'Marketing' | 'Operations' | 'Other'
type AuthMode = 'register' | 'login'
type Theme = 'dark' | 'light'
type WhiteboardTool = 'pen' | 'marker' | 'line' | 'arrow' | 'rectangle' | 'ellipse' | 'eraser'

interface WhiteboardPoint {
  x: number
  y: number
}

interface WhiteboardItem {
  id: string
  tool: Exclude<WhiteboardTool, 'eraser'>
  points: WhiteboardPoint[]
  color: string
  width: number
  opacity: number
  ownerId: string
}

interface BoardColumn {
  id: string
  title: string
  color: string
}

interface BoardCard {
  id: string
  title: string
  description: string
  columnId: string
  priority: Priority
  assignee: string
  dueLabel: string
  tags: string[]
  order: number
}

interface BoardSummary {
  id: string
  name: string
  domain: Domain
  ownerId: string
  taskCount: number
  createdAt: string
}

interface User {
  id: string
  email: string
}

interface Review {
  source: 'local' | 'openai'
  summary: string
  highlights: string[]
  actionItems: string[]
}

interface ApiErrorBody {
  error?: string
}

const columns: BoardColumn[] = [
  { id: 'todo', title: 'To do', color: 'violet' },
  { id: 'progress', title: 'In progress', color: 'blue' },
  { id: 'review', title: 'In review', color: 'amber' },
  { id: 'done', title: 'Done', color: 'green' },
]

function toArrayBuffer(update: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(update.byteLength)
  new Uint8Array(buffer).set(update)
  return buffer
}

function initials(email: string): string {
  return email.split('@')[0]?.slice(0, 2).toUpperCase() || 'YO'
}

function localReview(text: string): Omit<Review, 'source'> {
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map((part) => part.trim()).filter(Boolean)
  const actionItems = sentences.filter((sentence) =>
    /^(?:[-*]\s*)?(?:todo|next|action|blocker|follow[- ]?up)\s*[:-]/i.test(sentence)
  ).slice(0, 5)
  return {
    summary: sentences.slice(0, 2).join(' ').slice(0, 500) || 'No summary could be extracted.',
    highlights: sentences.filter((sentence) => !actionItems.includes(sentence)).slice(0, 4),
    actionItems,
  }
}

async function readError(response: Response): Promise<string> {
  const body = await response.json() as ApiErrorBody
  return body.error || `Request failed (${response.status}).`
}

const WHITEBOARD_WIDTH = 1200
const WHITEBOARD_HEIGHT = 720

function whiteboardVertices(item: WhiteboardItem): WhiteboardPoint[] {
  const start = item.points[0]
  const end = item.points[item.points.length - 1]
  if (!start || !end) return []
  if (item.tool === 'rectangle') {
    return [
      start,
      { x: end.x, y: start.y },
      end,
      { x: start.x, y: end.y },
    ]
  }
  if (item.tool === 'ellipse') {
    const centerX = (start.x + end.x) / 2
    const centerY = (start.y + end.y) / 2
    const radiusX = Math.abs(end.x - start.x) / 2
    const radiusY = Math.abs(end.y - start.y) / 2
    return Array.from({ length: 33 }, (_, index) => {
      const angle = (index / 32) * Math.PI * 2
      return { x: centerX + Math.cos(angle) * radiusX, y: centerY + Math.sin(angle) * radiusY }
    })
  }
  if (item.tool === 'line' || item.tool === 'arrow') return [start, end]
  return item.points
}

function distanceToSegment(point: WhiteboardPoint, start: WhiteboardPoint, end: WhiteboardPoint): number {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const lengthSquared = dx * dx + dy * dy
  if (!lengthSquared) return Math.hypot(point.x - start.x, point.y - start.y)
  const ratio = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared))
  return Math.hypot(point.x - (start.x + ratio * dx), point.y - (start.y + ratio * dy))
}

function eraserHitsItem(point: WhiteboardPoint, item: WhiteboardItem): boolean {
  const vertices = whiteboardVertices(item)
  const radius = 18 + item.width / 2
  if (vertices.length === 1) return Math.hypot(point.x - vertices[0].x, point.y - vertices[0].y) <= radius
  for (let index = 1; index < vertices.length; index += 1) {
    if (distanceToSegment(point, vertices[index - 1], vertices[index]) <= radius) return true
  }
  const closed = item.tool === 'rectangle' || item.tool === 'ellipse'
  return closed && vertices.length > 1 && distanceToSegment(point, vertices[vertices.length - 1], vertices[0]) <= radius
}

function whiteboardPath(points: WhiteboardPoint[], closed = false): string {
  if (!points.length) return ''
  const path = points.map((point, index) => `${index ? 'L' : 'M'}${point.x} ${point.y}`).join(' ')
  return closed ? `${path} Z` : path
}

function Whiteboard({ doc, localOrigin, user, theme, demo = false, onContinueToAuth }: {
  doc: Y.Doc
  localOrigin: object
  user: User
  theme: Theme
  demo?: boolean
  onContinueToAuth?: (mode: AuthMode) => void
}) {
  const strokes = doc.getMap<WhiteboardItem>('whiteboard-items')
  const [items, setItems] = useState(() => [...strokes.values()])
  const [tool, setTool] = useState<WhiteboardTool>('pen')
  const [color, setColor] = useState<string | null>(null)
  const activeColor = color ?? '#f8f7ff'
  const [draft, setDraft] = useState<WhiteboardItem | null>(null)
  const [eraserPoint, setEraserPoint] = useState<WhiteboardPoint | null>(null)
  const [, setHistoryRevision] = useState(0)
  const activeDraft = useRef<WhiteboardItem | null>(null)
  const erasing = useRef(false)
  const lastSyncAt = useRef(0)
  const undoManager = useMemo(() => new Y.UndoManager(strokes, {
    trackedOrigins: new Set([localOrigin]),
    captureTimeout: 60000,
  }), [localOrigin, strokes])

  useEffect(() => {
    const refresh = () => setItems([...strokes.values()])
    doc.on('update', refresh)
    return () => doc.off('update', refresh)
  }, [doc, strokes])

  useEffect(() => {
    const refreshHistory = () => setHistoryRevision((revision) => revision + 1)
    undoManager.on('stack-item-added', refreshHistory)
    undoManager.on('stack-item-popped', refreshHistory)
    undoManager.on('stack-cleared', refreshHistory)
    return () => {
      undoManager.off('stack-item-added', refreshHistory)
      undoManager.off('stack-item-popped', refreshHistory)
      undoManager.off('stack-cleared', refreshHistory)
      undoManager.destroy()
    }
  }, [undoManager])

  const toBoardPoint = (event: React.PointerEvent<SVGSVGElement>): WhiteboardPoint => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const scale = Math.min(bounds.width / WHITEBOARD_WIDTH, bounds.height / WHITEBOARD_HEIGHT)
    const renderedWidth = WHITEBOARD_WIDTH * scale
    const renderedHeight = WHITEBOARD_HEIGHT * scale
    const offsetX = (bounds.width - renderedWidth) / 2
    const offsetY = (bounds.height - renderedHeight) / 2
    return {
      x: Math.max(0, Math.min(WHITEBOARD_WIDTH, (event.clientX - bounds.left - offsetX) / scale)),
      y: Math.max(0, Math.min(WHITEBOARD_HEIGHT, (event.clientY - bounds.top - offsetY) / scale)),
    }
  }

  const eraseAt = (point: WhiteboardPoint) => {
    const hitIds = [...strokes.entries()]
      .filter(([, item]) => eraserHitsItem(point, item))
      .map(([id]) => id)
    if (!hitIds.length) return
    doc.transact(() => hitIds.forEach((id) => strokes.delete(id)), localOrigin)
  }

  const startPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId)
    const point = toBoardPoint(event)
    setEraserPoint(point)
    undoManager.stopCapturing()
    lastSyncAt.current = 0
    if (tool === 'eraser') {
      erasing.current = true
      eraseAt(point)
      return
    }
    const width = tool === 'marker' ? 18 : tool === 'pen' ? 4 : 3
    const item: WhiteboardItem = {
      id: crypto.randomUUID(),
      tool,
      points: [point],
      color: activeColor,
      width,
      opacity: tool === 'marker' ? 0.42 : 0.94,
      ownerId: user.id,
    }
    activeDraft.current = item
    setDraft(item)
    doc.transact(() => strokes.set(item.id, item), localOrigin)
  }

  const movePointer = (event: React.PointerEvent<SVGSVGElement>) => {
    const point = toBoardPoint(event)
    setEraserPoint(point)
    if (tool === 'eraser') {
      if (erasing.current && event.buttons === 1) eraseAt(point)
      return
    }
    const current = activeDraft.current
    if (!current) return
    const freehand = current.tool === 'pen' || current.tool === 'marker'
    const previousPoint = current.points[current.points.length - 1]
    if (freehand && previousPoint && Math.hypot(point.x - previousPoint.x, point.y - previousPoint.y) < 3) return
    const points = freehand
      ? [...current.points, point]
      : [current.points[0], point]
    const next = { ...current, points }
    activeDraft.current = next
    setDraft(next)
    const now = performance.now()
    if (now - lastSyncAt.current >= 32) {
      lastSyncAt.current = now
      doc.transact(() => strokes.set(next.id, next), localOrigin)
    }
  }

  const finishPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    const current = activeDraft.current
    if (!current) {
      if (erasing.current) {
        undoManager.stopCapturing()
        erasing.current = false
      }
      return
    }
    const point = toBoardPoint(event)
    const points = current.tool === 'pen' || current.tool === 'marker'
      ? [...current.points, point]
      : [current.points[0], point]
    const finalItem = { ...current, points }
    doc.transact(() => strokes.set(finalItem.id, finalItem), localOrigin)
    undoManager.stopCapturing()
    activeDraft.current = null
    setDraft(null)
  }

  const renderedItems = [...items.filter((item) => item.id !== draft?.id), ...(draft ? [draft] : [])]
  const colors = ['#f8f7ff', '#b4a7ff', '#72dfbf', '#ffb66d', '#ff7d9a']

  return (
    <section className={`whiteboard-shell ${demo ? 'guest-whiteboard' : ''} ${theme === 'light' ? 'whiteboard-light' : ''}`} aria-label={demo ? 'Guest demo whiteboard' : 'Collaborative whiteboard'} data-demo={demo}>
      <div className="whiteboard-heading">
        <div><span className="section-kicker">{demo ? 'LOCAL GUEST DEMO' : 'SHARED CANVAS'}</span><h2>{demo ? 'Make a little mess.' : 'Sketch it together.'}</h2><p>{demo ? 'Pick a tool and draw. Nothing here is saved or shared.' : 'Every mark syncs to authorized teammates as you draw.'}</p></div>
        <span className="whiteboard-live"><i /> {demo ? 'Local only' : 'Yjs live'}</span>
      </div>
      <div className="whiteboard-toolbar" role="toolbar" aria-label="Whiteboard tools">
        <div className="whiteboard-tool-group">
          {([
            ['pen', 'Pen', '✎'],
            ['marker', 'Marker', '▰'],
            ['line', 'Line', '／'],
            ['arrow', 'Arrow', '↗'],
            ['rectangle', 'Rectangle', '□'],
            ['ellipse', 'Ellipse', '○'],
            ['eraser', 'Eraser', '⌫'],
          ] as const).map(([id, label, icon]) => (
            <button key={id} type="button" className={`whiteboard-tool ${tool === id ? 'selected' : ''}`} aria-label={label} aria-pressed={tool === id} title={label} onClick={() => setTool(id)}>
              <span aria-hidden="true">{icon}</span><small>{label}</small>
            </button>
          ))}
        </div>
        <div className="whiteboard-colors" role="group" aria-label="Ink color">
          {colors.map((swatch) => <button key={swatch} type="button" className={`ink-swatch ${activeColor === swatch ? 'selected' : ''}`} aria-label={`Use ${swatch} ink`} aria-pressed={activeColor === swatch} style={{ '--swatch': swatch } as React.CSSProperties} onClick={() => setColor(swatch)} />)}
        </div>
        <div className="whiteboard-history">
          <button type="button" aria-label="Undo my last whiteboard edit" title="Undo" disabled={!undoManager.undoStack.length} onClick={() => undoManager.undo()}>↶</button>
          <button type="button" aria-label="Redo my last whiteboard edit" title="Redo" disabled={!undoManager.redoStack.length} onClick={() => undoManager.redo()}>↷</button>
        </div>
      </div>
      <div className="whiteboard-stage">
        <svg
          className="whiteboard-svg"
          viewBox={`0 0 ${WHITEBOARD_WIDTH} ${WHITEBOARD_HEIGHT}`}
          role="img"
          aria-label="Shared grid canvas. Choose a tool and draw."
          onPointerDown={startPointer}
          onPointerMove={movePointer}
          onPointerUp={finishPointer}
          onPointerCancel={finishPointer}
          onPointerLeave={() => { if (!activeDraft.current) setEraserPoint(null) }}
          style={{ cursor: tool === 'eraser' ? 'none' : 'crosshair' }}
        >
          {renderedItems.map((item) => {
            const vertices = whiteboardVertices(item)
            const closed = item.tool === 'rectangle' || item.tool === 'ellipse'
            const path = whiteboardPath(vertices, closed)
            const start = vertices[0]
            const end = vertices[vertices.length - 1]
            let arrowHead = ''
            if (item.tool === 'arrow' && start && end) {
              const angle = Math.atan2(end.y - start.y, end.x - start.x)
              const size = Math.max(10, item.width * 3)
              const left = { x: end.x - size * Math.cos(angle - Math.PI / 6), y: end.y - size * Math.sin(angle - Math.PI / 6) }
              const right = { x: end.x - size * Math.cos(angle + Math.PI / 6), y: end.y - size * Math.sin(angle + Math.PI / 6) }
              arrowHead = `M${left.x} ${left.y} L${end.x} ${end.y} L${right.x} ${right.y}`
            }
            return <g key={item.id} opacity={item.opacity}><path d={path} fill="none" stroke={item.color} strokeWidth={item.width} strokeLinecap="round" strokeLinejoin="round" />{arrowHead && <path d={arrowHead} fill="none" stroke={item.color} strokeWidth={item.width} strokeLinecap="round" strokeLinejoin="round" />}{vertices.length === 1 && <circle cx={start.x} cy={start.y} r={item.width / 2} fill={item.color} />}</g>
          })}
          {tool === 'eraser' && eraserPoint && <circle className="eraser-cursor" cx={eraserPoint.x} cy={eraserPoint.y} r="18" />}
        </svg>
      </div>
      <div className="whiteboard-footnote"><span>✳</span>{demo ? 'Guest work stays in this page only and disappears when you leave. Sign up or log in to save and share boards.' : 'Erasing removes only the marks touched. Undo and redo apply to your own edits.'}</div>
      {demo && onContinueToAuth && <div className="guest-whiteboard-actions"><button type="button" className="button button-primary" onClick={() => onContinueToAuth('register')}>Create an account to save work <span>↗</span></button><button type="button" className="guest-login-button" onClick={() => onContinueToAuth('login')}>Already have an account? Log in</button></div>}
    </section>
  )
}

function GuestDemo({ theme, onToggleTheme, onBack, onContinueToAuth }: {
  theme: Theme
  onToggleTheme: () => void
  onBack: () => void
  onContinueToAuth: (mode: AuthMode) => void
}) {
  const doc = useMemo(() => new Y.Doc(), [])
  const localOrigin = useMemo(() => ({ guestDemo: true }), [])
  const guestUser = useMemo(() => ({ id: 'guest-demo', email: 'Guest demo' }), [])

  useEffect(() => () => doc.destroy(), [doc])

  return (
    <div className="guest-demo-page">
      <header className="guest-demo-header">
        <a className="landing-brand" href="#home" onClick={(event) => { event.preventDefault(); onBack() }} aria-label="Return to Orbit home"><span className="brand-mark">o</span>orbit</a>
        <div className="guest-demo-label"><span>✳</span><span><strong>Guest playground</strong><small>Local only · not saved or shared</small></span></div>
        <div className="guest-demo-nav">
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          <button type="button" className="guest-login-button" onClick={() => onContinueToAuth('login')}>Log in</button>
          <button type="button" className="button button-primary guest-signup-button" onClick={() => onContinueToAuth('register')}>Sign up <span>↗</span></button>
        </div>
      </header>
      <main className="guest-demo-main">
        <div className="guest-demo-intro"><span className="section-kicker">NO ACCOUNT NEEDED TO TRY</span><h1>Draw first.<br /><em>Decide later.</em></h1><p>Play with the graph-paper canvas and tools. Your sketch lives only in this page; create an account when you want a board you can keep and share.</p></div>
        <Whiteboard doc={doc} localOrigin={localOrigin} user={guestUser} theme={theme} demo onContinueToAuth={onContinueToAuth} />
        <div className="guest-demo-footer"><span>Your demo stays private to this browser session.</span><button type="button" onClick={() => onContinueToAuth('register')}>Ready to keep a board? Create an account <span>↗</span></button></div>
      </main>
    </div>
  )
}

function ThemeToggle({ theme, onToggle }: { theme: Theme; onToggle: () => void }) {
  const nextTheme = theme === 'dark' ? 'light' : 'dark'
  return (
    <button className="theme-toggle" type="button" aria-label={`Switch to ${nextTheme} mode`} title={`Switch to ${nextTheme} mode`} onClick={onToggle}>
      <span aria-hidden="true">{theme === 'dark' ? '☀' : '☾'}</span>
    </button>
  )
}

function LandingPage({ token, onAuthenticated, theme, onToggleTheme, onTryDemo, initialAuthMode }: {
  token: string | null
  onAuthenticated: (token: string, user: User) => void
  theme: Theme
  onToggleTheme: () => void
  onTryDemo: () => void
  initialAuthMode: AuthMode
}) {
  const [authMode, setAuthMode] = useState<AuthMode>(initialAuthMode)
  const [authEmail, setAuthEmail] = useState('')
  const [authPassword, setAuthPassword] = useState('')
  const [authError, setAuthError] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [reviewText, setReviewText] = useState('')
  const [review, setReview] = useState<Review | null>(null)
  const [reviewError, setReviewError] = useState('')
  const [reviewBusy, setReviewBusy] = useState(false)

  useEffect(() => {
    if (window.location.hash === '#auth') document.getElementById('auth')?.scrollIntoView()
  }, [])

  const reviewSprint = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const text = reviewText.trim()
    if (!text || reviewBusy) return
    setReviewBusy(true)
    setReviewError('')
    try {
      if (!token) {
        setReview({ source: 'local', ...localReview(text) })
        return
      }
      const response = await fetch('/api/sprint-review', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text }),
      })
      if (!response.ok) throw new Error(await readError(response))
      setReview(await response.json() as Review)
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : 'The sprint review could not be completed.')
    } finally {
      setReviewBusy(false)
    }
  }

  const authenticate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setAuthBusy(true)
    setAuthError('')
    try {
      const response = await fetch(`/api/auth/${authMode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: authEmail, password: authPassword }),
      })
      if (!response.ok) throw new Error(await readError(response))
      const result = await response.json() as { token: string; user: User }
      onAuthenticated(result.token, result.user)
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Could not authenticate.')
    } finally {
      setAuthBusy(false)
    }
  }

  return (
    <div className="landing">
      <header className="landing-nav">
        <a className="landing-brand" href="#home" aria-label="Orbit home"><span className="brand-mark">o</span>orbit</a>
        <nav aria-label="Main navigation">
          <a href="#home">Home</a><a href="#about">About</a><a href="#features">Features</a><a href="#use-cases">Use cases</a><a href="#sprint-review">Sprint review</a>
        </nav>
        <div className="landing-nav-actions">
          <ThemeToggle theme={theme} onToggle={onToggleTheme} />
          <a className="nav-login" href="#auth" onClick={() => setAuthMode('login')}>Log in</a>
          <a className="button button-small button-primary" href="#auth" onClick={() => setAuthMode('register')}>Get started <span>↗</span></a>
        </div>
      </header>

      <main>
        <section className="landing-hero" id="home">
          <div className="hero-copy">
            <div className="hero-kicker"><span>✳</span> A calmer way to ship together</div>
            <h1>Good work moves<br />better <em>together.</em></h1>
            <p>One shared flowboard for the plans, tasks, and tiny updates that move a team forward — live, as they happen.</p>
            <div className="hero-actions">
              <a className="button button-primary" href="#auth" onClick={() => setAuthMode('register')}>Create your free workspace <span>↗</span></a>
              <button className="button button-demo" type="button" onClick={onTryDemo}>Try the whiteboard demo <span>✎</span></button>
              <a className="text-link" href="#features">See how it works <span>↓</span></a>
            </div>
            <div className="hero-note"><span className="avatar avatar-lavender">AM</span><span className="avatar avatar-peach">JD</span><span className="avatar avatar-green">SK</span><span>Ideas in sync, not in silos.</span></div>
          </div>
          <div className="phone-stage" aria-label="Preview of the Orbit collaborative board">
            <div className="phone-orbit orbit-one" /><div className="phone-orbit orbit-two" />
            <div className="phone-glow" />
            <div className="phone">
              <div className="phone-frame">
                <div className="phone-island" />
                <div className="phone-screen">
                  <div className="phone-status"><span>9:41</span><span>●●● ◖</span></div>
                  <div className="phone-appbar"><span className="phone-logo">o</span><strong>Team whiteboard</strong><button type="button" aria-label="Board menu">···</button></div>
                  <div className="phone-live"><i /> Live with your team</div>
                  <div className="phone-metric-row"><span>SHARED CANVAS</span><span><i /> Team connected</span></div>
                  <div className="phone-whiteboard-demo">
                    <svg viewBox="0 0 280 116" role="img" aria-label="Illustrative shared whiteboard with grid, marker strokes, and a shape">
                      <defs><pattern id="phone-grid" width="14" height="14" patternUnits="userSpaceOnUse"><path d="M14 0H0V14" fill="none" stroke="#383943" strokeWidth="1" /></pattern></defs>
                      <rect width="280" height="116" rx="8" fill="#15161d" /><rect width="280" height="116" rx="8" fill="url(#phone-grid)" />
                      <path d="M19 75 C44 29 58 90 89 52 S122 42 142 66" fill="none" stroke="#f8f7ff" strokeWidth="3" strokeLinecap="round" />
                      <path d="M162 26 L228 82" fill="none" stroke="#b4a7ff" strokeWidth="6" strokeLinecap="round" opacity=".68" />
                      <rect x="188" y="36" width="51" height="42" rx="4" fill="none" stroke="#72dfbf" strokeWidth="2" />
                      <path d="M151 78 L176 53 L179 63 Z" fill="#ffb66d" />
                      <g className="phone-cursor"><circle cx="91" cy="51" r="4" fill="#ffb66d" /><rect x="96" y="46" width="27" height="12" rx="4" fill="#ffb66d" /><text x="102" y="55" fill="#241912" fontSize="7">AM</text></g>
                    </svg>
                    <div><span>Pen</span><span>Marker</span><span>Shapes</span><span>Erase</span></div>
                  </div>
                  <div className="phone-section-heading"><strong>Team flow</strong><span>View all ↗</span></div>
                  <div className="phone-task"><i className="task-state state-green">✓</i><span><b>Research complete</b><small>Product discovery</small></span><i className="avatar avatar-lavender">AM</i></div>
                  <div className="phone-task"><i className="task-state state-purple">↗</i><span><b>Design handoff</b><small>Website refresh</small></span><i className="avatar avatar-peach">JD</i></div>
                  <div className="phone-task"><i className="task-state state-blue">•</i><span><b>Sprint planning</b><small>Product launch</small></span><i className="avatar avatar-green">SK</i></div>
                  <div className="phone-bottom"><span>⌂</span><span className="selected">▦</span><span>◷</span><span>◉</span></div>
                </div>
              </div>
            </div>
            <div className="floating-note note-live"><span className="live-pulse" /><span><b>Changes are live</b><small>Your team is in sync</small></span></div>
            <div className="floating-note note-ai"><span className="note-spark">✳</span><span><b>Sprint review</b><small>Highlights, in a moment</small></span></div>
          </div>
        </section>

        <section className="trust-strip" aria-label="Product attributes"><span>BUILT FOR THE WAY TEAMS WORK NOW</span><div><b>Shared by default</b><b>Updates as you work</b><b>Your board, your call</b></div></section>

        <section className="story-section" id="about">
          <div className="section-kicker">THE SPACE BETWEEN IDEAS AND DONE</div>
          <div className="story-grid"><h2>Less chasing updates.<br /><em>More making progress.</em></h2><div><p>Orbit is a real-time flowboard for teams that want the work itself to tell the story. Create a board, invite a teammate with its private ID, and see edits appear on both screens.</p><p>Boards are private until you choose to share. A random invite ID grants access to that board — it is not a password or a substitute for account security.</p></div></div>
          <div className="story-cards">
            <article><span className="story-icon icon-violet">↗</span><h3>See the work move</h3><p>Changes sync live across people connected to the same board.</p></article>
            <article><span className="story-icon icon-peach">⌘</span><h3>Make space for focus</h3><p>Tasks, owners, and next steps live together instead of scattered across chats.</p></article>
            <article><span className="story-icon icon-green">✳</span><h3>Keep control in your hands</h3><p>Start locally, invite intentionally, and choose whether to configure extra services.</p></article>
          </div>
        </section>

        <section className="feature-section" id="features">
          <div className="feature-top"><div><div className="section-kicker">A SHARED PICTURE OF THE WORK</div><h2>Small handoffs.<br /><em>Fewer blind spots.</em></h2></div><p>Orbit brings the everyday rhythm of a project into one calm, collaborative space.</p></div>
          <div className="feature-grid">
            <article className="feature-card feature-large"><div className="feature-label">01 / LIVE COLLABORATION</div><div className="mini-board"><div className="mini-board-head"><span>Launch workspace</span><span><i /> Shared live</span></div><div className="mini-lanes"><div><b>To do</b><span>Map first-run flow</span><span>Agree on launch goals</span></div><div><b>In progress</b><span>Build shared board</span><span className="collab-card">API contract <i className="cursor-label">Jordan ↗</i></span></div><div><b>Done</b><span>Team kickoff</span></div></div></div><h3>One board, in real time.</h3><p>Work together in Kanban or on a gridded whiteboard. Yjs merges edits and the WebSocket relays them to authorized board members.</p></article>
            <article className="feature-card"><div className="feature-label">02 / YOUR WORKSPACE</div><div className="domain-art"><span>Product</span><span>Engineering</span><span>Design</span><i>✳</i><span>Marketing</span></div><h3>Organized around your work.</h3><p>Create boards by project or domain, then keep owned and shared work in view.</p></article>
            <article className="feature-card"><div className="feature-label">03 / CLEAR INVITES</div><div className="invite-art"><span className="invite-lock">⌑</span><code>Board invite ID</code><span className="invite-copy">Copy ID&nbsp; ↗</span></div><h3>Invite with intention.</h3><p>Only a signed-in teammate with a valid board ID can join. Share IDs privately — anyone holding one can request access.</p></article>
          </div>
        </section>

        <section className="use-case-section" id="use-cases">
          <div className="use-case-heading"><div><div className="section-kicker">ROOM FOR DIFFERENT KINDS OF WORK</div><h2>One shared space.<br /><em>Many ways to use it.</em></h2></div><p>Start with a board, bring people in with a private invite ID, and choose the view that fits the work.</p></div>
          <div className="use-case-grid">
            <article><span>01 / TEAM RHYTHMS</span><div className="use-case-icon">◷</div><h3>Standups without the status chase</h3><p>Keep priorities, owners, and blockers together so teammates can catch up in the same workspace.</p></article>
            <article><span>02 / PRODUCT &amp; DESIGN</span><div className="use-case-icon">✎</div><h3>Sketch a flow as you discuss it</h3><p>Use freehand pen and marker strokes, arrows, and shapes to make a shared idea visible.</p></article>
            <article><span>03 / PLANNING SESSIONS</span><div className="use-case-icon">▦</div><h3>Turn a workshop into next steps</h3><p>Capture the working session on a grid canvas, then track follow-up tasks on the board.</p></article>
            <article><span>04 / SPRINT WRAP-UPS</span><div className="use-case-icon">✳</div><h3>Find the useful signal in notes</h3><p>Review sprint text locally or optionally use a server-configured AI provider to pull out highlights and actions.</p></article>
          </div>
          <a className="use-case-link" href="#auth">Create a workspace for your team <span>↗</span></a>
        </section>

        <section className="review-section" id="sprint-review">
          <div className="review-copy"><div className="section-kicker">FROM NOTES TO NEXT STEPS</div><h2>A sprint review that<br /><em>finds the signal.</em></h2><p>Paste generated notes or sprint text. Orbit pulls out a concise summary, highlights, and action items. Without an AI key, the local review stays simple and transparent.</p><div className="review-assurance"><span>✳</span><span><b>Your text is not stored.</b><small>AI processing is optional and requires your own server-side key.</small></span></div></div>
          <div className="review-demo"><div className="review-window-head"><span className="window-dots"><i /><i /><i /></span><span>Sprint notes</span><span className="review-mode">{review?.source === 'openai' ? 'AI REVIEW' : 'LOCAL REVIEW'}</span></div>
            <form onSubmit={reviewSprint}><label className="sr-only" htmlFor="review-text">Sprint notes to review</label><textarea id="review-text" value={reviewText} onChange={(event) => setReviewText(event.target.value)} placeholder={'Paste sprint notes here…\n\nShipped onboarding improvements. Support requests fell this sprint.\nNext: finish the mobile QA pass.'} maxLength={12000} /><div className="review-controls"><span>{token ? 'Signed in · provider optional' : 'Local review · no account needed'}</span><button type="submit" disabled={!reviewText.trim() || reviewBusy}>{reviewBusy ? 'Reviewing…' : 'Review notes'} <span>↗</span></button></div></form>
            {review && <div className="review-result"><div className="result-heading"><span className="result-check">✓</span><strong>{review.source === 'openai' ? 'AI sprint review' : 'Local sprint review'}</strong><span>{review.source === 'openai' ? 'Provider enabled' : 'No AI key used'}</span></div><p>{review.summary}</p>{review.highlights.length > 0 && <div><b>Highlights</b><ul>{review.highlights.map((item, index) => <li key={`highlight-${index}`}>{item}</li>)}</ul></div>}{review.actionItems.length > 0 && <div><b>Action items</b><ul>{review.actionItems.map((item, index) => <li key={`action-${index}`}>{item}</li>)}</ul></div>}</div>}
            {reviewError && <p className="form-error" role="alert">{reviewError}</p>}
          </div>
        </section>

        <section className="signup-section" id="auth">
          <div className="signup-prompt"><div className="section-kicker">MAKE ROOM FOR GOOD WORK</div><h2>Your next board<br /><em>starts here.</em></h2><p>Set up a local account, create a board, and share its invite ID with the people you want to work with.</p><div className="signup-benefits"><span>✓ No hosted account required</span><span>✓ Passwords hashed on the server</span><span>✓ Optional local MongoDB persistence</span></div></div>
          <div className="auth-card"><div className="auth-card-head"><span className="auth-card-icon">o</span><div><strong>Welcome to Orbit</strong><small>Workspace access, made simple</small></div></div><div className="auth-tabs"><button type="button" className={authMode === 'register' ? 'active' : ''} onClick={() => { setAuthMode('register'); setAuthError('') }}>Create account</button><button type="button" className={authMode === 'login' ? 'active' : ''} onClick={() => { setAuthMode('login'); setAuthError('') }}>Log in</button></div><form onSubmit={authenticate}><label htmlFor="auth-email">Email</label><input id="auth-email" type="email" autoComplete="email" required maxLength={254} value={authEmail} onChange={(event) => setAuthEmail(event.target.value)} placeholder="you@example.com" /><label htmlFor="auth-password">Password</label><input id="auth-password" type="password" autoComplete={authMode === 'register' ? 'new-password' : 'current-password'} minLength={8} maxLength={72} required value={authPassword} onChange={(event) => setAuthPassword(event.target.value)} placeholder="At least 8 characters" />{authError && <p className="form-error" role="alert">{authError}</p>}<button className="button button-primary auth-submit" type="submit" disabled={authBusy}>{authBusy ? 'One moment…' : authMode === 'register' ? 'Create your account' : 'Log in'} <span>↗</span></button></form><p className="auth-footnote">{authMode === 'login' ? 'Sign-in never creates an account. First time here? Choose Create account first.' : 'Use a unique password. In local-only mode, account data lives in server memory until the server stops.'}</p></div>
        </section>
      </main>
      <footer className="landing-footer"><a className="landing-brand" href="#home"><span className="brand-mark">o</span>orbit</a><span>Shared work, moving forward.</span><nav aria-label="Footer navigation"><a href="#about">About</a><a href="#features">Features</a><a href="#use-cases">Use cases</a><a href="#auth">Get started</a></nav></footer>
    </div>
  )
}

function Dashboard({ token, user, onSignOut, onOpenBoard, theme, onToggleTheme }: { token: string; user: User; onSignOut: () => void; onOpenBoard: (board: BoardSummary) => void; theme: Theme; onToggleTheme: () => void }) {
  const [boards, setBoards] = useState<BoardSummary[] | null>(null)
  const [error, setError] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  const [boardName, setBoardName] = useState('')
  const [domain, setDomain] = useState<Domain>('Product')
  const [inviteId, setInviteId] = useState('')
  const [busy, setBusy] = useState(false)

  const loadBoards = useCallback(async (): Promise<BoardSummary[]> => {
    const response = await fetch('/api/boards', { headers: { Authorization: `Bearer ${token}` } })
    if (!response.ok) throw new Error(await readError(response))
    const result = await response.json() as { boards: BoardSummary[] }
    return result.boards
  }, [token])

  useEffect(() => {
    let active = true
    void loadBoards().then((result) => {
      if (!active) return
      setBoards(result)
      setError('')
    }).catch((loadError: unknown) => {
      if (!active) return
      setBoards([])
      setError(loadError instanceof Error ? loadError.message : 'Could not load boards.')
    })
    return () => { active = false }
  }, [loadBoards])

  const boardList = boards ?? []
  const ownedBoards = boardList.filter((board) => board.ownerId === user.id)
  const sharedBoards = boardList.length - ownedBoards.length
  const totalTasks = boardList.reduce((sum, board) => sum + board.taskCount, 0)
  const ownedRatio = boardList.length ? Math.round((ownedBoards.length / boardList.length) * 100) : 0
  const domainCounts = boardList.reduce<Partial<Record<Domain, number>>>((counts, board) => {
    counts[board.domain] = (counts[board.domain] ?? 0) + 1
    return counts
  }, {})

  const createBoard = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/boards', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: boardName, domain }),
      })
      if (!response.ok) throw new Error(await readError(response))
      const result = await response.json() as { board: BoardSummary }
      setBoards((current) => [...(current ?? []), result.board])
      setBoardName('')
      setShowCreate(false)
      onOpenBoard(result.board)
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : 'Could not create the board.')
    } finally {
      setBusy(false)
    }
  }

  const joinBoard = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/boards/join', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ boardId: inviteId.trim() }),
      })
      if (!response.ok) throw new Error(await readError(response))
      setInviteId('')
      setBoards(await loadBoards())
    } catch (joinError) {
      setError(joinError instanceof Error ? joinError.message : 'Could not join that board.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dashboard-page">
      <header className="dashboard-nav"><a className="landing-brand" href="#dashboard"><span className="brand-mark">o</span>orbit</a><div><span className="dashboard-email">{user.email}</span><ThemeToggle theme={theme} onToggle={onToggleTheme} /><button type="button" onClick={onSignOut}>Log out</button></div></header>
      <main className="dashboard-main">
        <div className="dashboard-welcome"><div><div className="section-kicker">YOUR WORKSPACE</div><h1>Good to see you.</h1><p>Here’s the work you own and the work shared with you.</p></div><button className="button button-primary" type="button" onClick={() => setShowCreate(true)}>＋ Create a board</button></div>
        <section className="stat-grid" aria-label="Workspace totals"><article><span>All boards</span><strong>{boardList.length}</strong><small>Boards you can access</small></article><article><span>Owned by you</span><strong>{ownedBoards.length}</strong><small>Your projects</small></article><article><span>Shared with you</span><strong>{sharedBoards}</strong><small>Collaborative projects</small></article><article><span>Total tasks</span><strong>{totalTasks}</strong><small>Across your boards</small></article></section>
        <section className="dashboard-insights"><article className="insight-card"><div className="insight-heading"><div><span className="section-kicker">BOARD ACCESS</span><h2>Owned &amp; shared</h2></div><span className="insight-total">{boardList.length} total</span></div><div className="ownership-chart"><div className="donut" style={{ background: `conic-gradient(#7669df 0 ${ownedRatio}%, #e6a980 ${ownedRatio}% 100%)` }}><div><strong>{boardList.length}</strong><span>boards</span></div></div><div className="chart-legend"><span><i className="legend-owned" />Owned by you <b>{ownedBoards.length}</b></span><span><i className="legend-shared" />Shared with you <b>{sharedBoards}</b></span><small>{boardList.length ? 'Based on boards available to this account.' : 'Create or join a board to see your breakdown.'}</small></div></div></article><article className="insight-card domain-card"><div className="insight-heading"><div><span className="section-kicker">PROJECT AREAS</span><h2>Boards by domain</h2></div></div>{boardList.length ? <div className="domain-breakdown">{Object.entries(domainCounts).map(([key, count]) => <div key={key}><span>{key}</span><div className="domain-bar"><i style={{ width: `${((count ?? 0) / boardList.length) * 100}%` }} /></div><b>{count}</b></div>)}</div> : <p className="empty-hint">Your project domains will appear here.</p>}</article></section>
        {error && <p className="dashboard-error" role="alert">{error}</p>}
        <section className="dashboard-boards"><div className="boards-title"><div><span className="section-kicker">YOUR PROJECT SPACE</span><h2>Boards <span>{boardList.length}</span></h2></div><form className="join-form" onSubmit={joinBoard}><input aria-label="Board invite ID" value={inviteId} onChange={(event) => setInviteId(event.target.value)} placeholder="Paste board invite ID" /><button type="submit" disabled={busy || !inviteId.trim()}>Join board</button></form></div>
          {boards === null ? <p className="empty-hint">Loading your boards…</p> : boardList.length ? <div className="board-grid">{boardList.map((board) => <article className="dashboard-board-card" key={board.id}><div className="board-card-top"><span className={`domain-chip domain-${board.domain.toLowerCase()}`}>{board.domain}</span><span>{board.ownerId === user.id ? 'Owned' : 'Shared'}</span></div><h3>{board.name}</h3><p>{board.taskCount} {board.taskCount === 1 ? 'task' : 'tasks'} · {board.ownerId === user.id ? 'Owned by you' : 'Shared with you'}</p><div className="board-card-bottom"><code title={board.id}>{board.id.slice(0, 8)}…</code><button type="button" onClick={() => onOpenBoard(board)}>Open board <span>↗</span></button></div></article>)}</div> : <div className="empty-boards"><span>▦</span><h3>Create your first board</h3><p>Start with a project, then share its invite ID with your collaborators.</p><button type="button" className="button button-primary" onClick={() => setShowCreate(true)}>Create your first board <span>↗</span></button></div>}
        </section>
      </main>
      {showCreate && <div className="modal-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setShowCreate(false) }}><section className="create-modal" role="dialog" aria-modal="true" aria-labelledby="create-title"><button className="modal-close" type="button" aria-label="Close" onClick={() => setShowCreate(false)}>×</button><span className="auth-card-icon">＋</span><h2 id="create-title">Create a board</h2><p>Give this project a name and a home.</p><form onSubmit={createBoard}><label htmlFor="board-name">Board name</label><input id="board-name" required maxLength={80} autoFocus value={boardName} onChange={(event) => setBoardName(event.target.value)} placeholder="e.g. Product launch" /><label htmlFor="board-domain">Project domain</label><select id="board-domain" value={domain} onChange={(event) => setDomain(event.target.value as Domain)}>{['Product', 'Design', 'Engineering', 'Marketing', 'Operations', 'Other'].map((item) => <option key={item}>{item}</option>)}</select><button className="button button-primary" disabled={busy}>{busy ? 'Creating…' : 'Create board'} <span>↗</span></button></form></section></div>}
    </div>
  )
}

function BoardWorkspace({ token, user, board, onBack, onSignOut, theme, onToggleTheme }: { token: string; user: User; board: BoardSummary; onBack: () => void; onSignOut: () => void; theme: Theme; onToggleTheme: () => void }) {
  const doc = useMemo(() => new Y.Doc(), [])
  const localOrigin = useMemo(() => ({ userId: user.id }), [user.id])
  const [snapshot, setSnapshot] = useState<{ columns: BoardColumn[]; cards: BoardCard[] }>({ columns: [], cards: [] })
  const [activeView, setActiveView] = useState<'board' | 'whiteboard'>('board')
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'reconnecting' | 'denied'>('connecting')
  const [command, setCommand] = useState('')
  const [assistantReply, setAssistantReply] = useState('Try “Add task: Write the launch checklist” or “Move Write the launch checklist to Done”.')
  const [assistantBusy, setAssistantBusy] = useState(false)
  const [addingTo, setAddingTo] = useState<string | null>(null)
  const [newTaskTitle, setNewTaskTitle] = useState('')
  const [inviteCopied, setInviteCopied] = useState(false)

  useEffect(() => {
    const refresh = () => setSnapshot({
      columns: [...doc.getMap<BoardColumn>('columns').values()],
      cards: [...doc.getMap<BoardCard>('cards').values()],
    })
    doc.on('update', refresh)
    let active = true
    let authorized = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let socket: WebSocket | undefined
    let retryDelay = 800

    const connect = () => {
      if (!active) return
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const base = import.meta.env.VITE_WS_URL || `${protocol}//${window.location.host}`
      socket = new WebSocket(`${base}/ws/boards/${board.id}`)
      socket.binaryType = 'arraybuffer'
      socket.onopen = () => {
        socket?.send(JSON.stringify({ type: 'auth', token }))
      }
      socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
        if (typeof event.data === 'string') {
          let message: { type?: string; error?: string }
          try {
            message = JSON.parse(event.data) as { type?: string; error?: string }
          } catch {
            socket?.close(1003, 'Unexpected text frame')
            return
          }
          if (message.type === 'auth:ok') {
            authorized = true
            retryDelay = 800
            setConnection('connected')
            socket?.send(toArrayBuffer(Y.encodeStateAsUpdate(doc)))
          } else if (message.type === 'auth:error') {
            setConnection('denied')
            socket?.close(1008, 'Access denied')
          }
          return
        }
        Y.applyUpdate(doc, new Uint8Array(event.data), socket)
      }
      socket.onerror = () => socket?.close()
      socket.onclose = (event) => {
        authorized = false
        if (!active) return
        if (event.code === 1008) {
          setConnection('denied')
          return
        }
        setConnection('reconnecting')
        retryTimer = setTimeout(connect, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 10000)
      }
    }

    const sendUpdate = (update: Uint8Array, origin: unknown) => {
      if (authorized && origin !== socket && socket?.readyState === WebSocket.OPEN) {
        socket.send(toArrayBuffer(update))
      }
    }
    doc.on('update', sendUpdate)
    connect()
    return () => {
      active = false
      if (retryTimer) clearTimeout(retryTimer)
      socket?.close()
      doc.off('update', refresh)
      doc.off('update', sendUpdate)
      doc.destroy()
    }
  }, [board.id, doc, token])

  const applyBoardChange = (change: (cards: Y.Map<BoardCard>) => void) => {
    doc.transact(() => change(doc.getMap<BoardCard>('cards')), localOrigin)
  }

  const addTask = (columnId: string) => {
    const title = newTaskTitle.trim()
    if (!title) return
    const order = Math.max(0, ...snapshot.cards.filter((card) => card.columnId === columnId).map((card) => card.order + 1))
    const card: BoardCard = {
      id: crypto.randomUUID(), title, description: '', columnId, priority: 'Medium',
      assignee: user.email, dueLabel: '', tags: [], order,
    }
    applyBoardChange((cards) => cards.set(card.id, card))
    setNewTaskTitle('')
    setAddingTo(null)
  }

  const moveCard = (cardId: string, columnId: string) => {
    const card = snapshot.cards.find((item) => item.id === cardId)
    if (!card || card.columnId === columnId) return
    const order = Math.max(0, ...snapshot.cards.filter((item) => item.columnId === columnId).map((item) => item.order + 1))
    applyBoardChange((cards) => cards.set(cardId, { ...card, columnId, order }))
  }

  const runCopilot = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const text = command.trim()
    if (!text || assistantBusy) return
    setAssistantBusy(true)
    setAssistantReply('Working on it…')
    try {
      const response = await fetch(`/api/boards/${board.id}/copilot`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: text }),
      })
      const result = await response.json() as { message?: string; error?: string }
      setAssistantReply(result.message ?? result.error ?? 'The command could not be completed.')
      if (response.ok) setCommand('')
    } catch {
      setAssistantReply('Could not reach the local board server.')
    } finally {
      setAssistantBusy(false)
    }
  }

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(board.id)
      setInviteCopied(true)
      setTimeout(() => setInviteCopied(false), 1800)
    } catch {
      setAssistantReply(`Copy failed. Share this board ID privately: ${board.id}`)
    }
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="brand" href="#dashboard" onClick={onBack} aria-label="Orbit dashboard"><span className="brand-mark">o</span><span>orbit</span></a>
        <button className="workspace-picker" type="button" onClick={onBack}><span className="workspace-symbol">{initials(user.email)[0]}</span><span className="workspace-copy"><strong>{user.email}</strong><small>Your workspace</small></span><span className="chevron">⌄</span></button>
        <div className="side-label">WORKSPACE</div>
        <nav className="side-nav" aria-label="Workspace"><a href="#dashboard" className="nav-item" onClick={onBack}><span className="nav-icon">⌂</span>Overview</a><a href="#board" className="nav-item selected"><span className="nav-icon">▦</span>Boards</a></nav>
        <div className="side-label boards-label">CURRENT BOARD <button type="button" aria-label="Back to boards" onClick={onBack}>⌂</button></div>
        <nav className="side-nav"><a href="#board" className="board-link active"><i className="board-dot purple" />{board.name}</a><span className="board-link"><i className="board-dot teal" />{board.domain}</span></nav>
        <div className="sidebar-bottom"><button type="button" className="help-link" onClick={onBack}><span>?</span>All boards</button><button type="button" className="profile" onClick={onSignOut}><span className="avatar avatar-user">{initials(user.email)}</span><span className="profile-copy"><strong>{user.email}</strong><small>Log out</small></span><span className="chevron">↗</span></button></div>
      </aside>

      <main className="main-area" id="board">
        <header className="topbar"><div className="breadcrumbs"><button type="button" onClick={onBack}>Boards</button><span className="crumb-slash">/</span><strong>{board.name}</strong><span className="private-badge">{board.ownerId === user.id ? 'Owner' : 'Shared'}</span></div><div className="top-actions"><div className={`sync-status ${connection}`}><i />{connection === 'connected' ? 'Live' : connection === 'connecting' ? 'Connecting' : connection === 'denied' ? 'Access denied' : 'Reconnecting'}</div><ThemeToggle theme={theme} onToggle={onToggleTheme} /><button type="button" className="share-button" onClick={() => void copyInvite()}>{inviteCopied ? 'Copied invite ID' : '↗ Share invite ID'}</button></div></header>
        <div className="board-content">
          <div className="board-heading"><div><div className="eyebrow"><span className="eyebrow-mark">◈</span> {board.domain.toUpperCase()}</div><h1>{board.name}</h1><p className="board-subtitle">A little progress each day adds up to big results.</p><p className="board-share-id">Invite ID: <code>{board.id}</code> <span>Anyone with this ID can join — share privately.</span></p></div><div className="board-heading-actions"><button className="view-button" type="button" onClick={onBack}>All boards ↗</button></div></div>
          <div className="board-toolbar"><div className="toolbar-tabs"><button type="button" className={`tab ${activeView === 'board' ? 'active' : ''}`} aria-pressed={activeView === 'board'} onClick={() => setActiveView('board')}>Board</button><button type="button" className={`tab ${activeView === 'whiteboard' ? 'active' : ''}`} aria-pressed={activeView === 'whiteboard'} onClick={() => setActiveView('whiteboard')}>Whiteboard</button><button type="button" className="tab" disabled>Timeline</button><button type="button" className="tab" disabled>Files</button></div><div className="toolbar-actions"><span className="board-collab-note">Yjs live sync · authorized members</span></div></div>
          {activeView === 'board' ? <>
          <section className="kanban-board" aria-label="Kanban board">{(snapshot.columns.length ? snapshot.columns : columns).map((column) => {
            const columnCards = snapshot.cards.filter((card) => card.columnId === column.id).sort((a, b) => a.order - b.order)
            return <section className="board-column" key={column.id} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); const cardId = event.dataTransfer.getData('text/plain'); if (cardId) moveCard(cardId, column.id) }} aria-label={`${column.title}, ${columnCards.length} tasks`}><header className="column-heading"><span className={`column-dot ${column.color}`} /><h2>{column.title}</h2><span className="column-count">{columnCards.length}</span></header><div className="card-list">{columnCards.map((card) => <article key={card.id} className="task-card" draggable onDragStart={(event) => event.dataTransfer.setData('text/plain', card.id)}><div className="card-topline"><span className={`priority ${card.priority.toLowerCase()}`}><i />{card.priority}</span><button type="button" className="card-menu" aria-label={`Delete ${card.title}`} onClick={() => applyBoardChange((cards) => cards.delete(card.id))}>×</button></div><h3>{card.title}</h3>{card.description && <p className="card-description">{card.description}</p>}{card.tags.length > 0 && <div className="tag-row">{card.tags.map((tag) => <span className={`task-tag tag-${tag.toLowerCase()}`} key={tag}>{tag}</span>)}</div>}<footer className="card-footer"><span className="avatar avatar-user">{initials(card.assignee)}</span>{card.dueLabel && <span className="due-date">◷ {card.dueLabel}</span>}</footer></article>)}{addingTo === column.id ? <form className="new-task-form" onSubmit={(event) => { event.preventDefault(); addTask(column.id) }}><input autoFocus aria-label="New task title" value={newTaskTitle} onChange={(event) => setNewTaskTitle(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape') setAddingTo(null) }} placeholder="What needs to be done?" /><div><button type="button" onClick={() => setAddingTo(null)}>Cancel</button><button type="submit" className="save-task" disabled={!newTaskTitle.trim()}>Add task</button></div></form> : <button type="button" className="add-task" onClick={() => setAddingTo(column.id)}><span>+</span> Add task</button>}</div></section>
          })}</section>
          <div className="board-footer"><span>{snapshot.cards.length} tasks</span><span className="footer-dot" />Changes sync in real time for board members</div>
          </> : <Whiteboard doc={doc} localOrigin={localOrigin} user={user} theme={theme} />}
        </div>
      </main>
      <aside className="copilot-panel" aria-label="Orbit board assistant"><header className="copilot-header"><div className="copilot-title"><span className="copilot-spark">✳</span><div><strong>Orbit assistant</strong><small>LOCAL BOARD COMMANDS</small></div></div></header><div className="copilot-thread"><div className="copilot-welcome"><span className="welcome-spark">✳</span><h2>Work, in motion.</h2><p>Ask me to add a task or move one between columns. This local assistant uses rules, not an AI model.</p></div><div className="today-divider"><span>BOARD COMMANDS</span></div><div className="assistant-message"><span className="mini-spark">✳</span><div><span className="message-author">Orbit <small>local</small></span><p>{assistantReply}</p></div></div><div className="suggestion-label">TRY ASKING</div><div className="suggestions"><button type="button" onClick={() => setCommand('Add task: Write the launch checklist')}>＋ Add a task <span>↗</span></button><button type="button" onClick={() => setCommand('Move Write the launch checklist to Done')}>⇢ Move a task <span>↗</span></button></div></div><form className="copilot-composer" onSubmit={runCopilot}><textarea aria-label="Ask Orbit" value={command} onChange={(event) => setCommand(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form?.requestSubmit() } }} placeholder="Ask about this board…" rows={2} /><div className="composer-bottom"><span>Rule-based · no API key</span><button type="submit" disabled={!command.trim() || assistantBusy} aria-label="Send command">↑</button></div></form><p className="copilot-disclaimer">Review board changes before sharing.</p></aside>
    </div>
  )
}

function App() {
  const [token, setToken] = useState<string | null>(() => sessionStorage.getItem('orbit-token'))
  const [user, setUser] = useState<User | null>(null)
  const [authLoading, setAuthLoading] = useState(Boolean(token))
  const [selectedBoard, setSelectedBoard] = useState<BoardSummary | null>(null)
  const [showGuestDemo, setShowGuestDemo] = useState(false)
  const [initialAuthMode, setInitialAuthMode] = useState<AuthMode>('register')
  const [theme, setTheme] = useState<Theme>(() => localStorage.getItem('orbit-theme') === 'light' ? 'light' : 'dark')

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('orbit-theme', theme)
  }, [theme])

  useEffect(() => {
    if (!token) return
    let active = true
    void fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } })
      .then(async (response) => {
        if (!response.ok) throw new Error(await readError(response))
        const result = await response.json() as { user: User }
        if (active) setUser(result.user)
      })
      .catch(() => {
        if (!active) return
        sessionStorage.removeItem('orbit-token')
        setToken(null)
      })
      .finally(() => { if (active) setAuthLoading(false) })
    return () => { active = false }
  }, [token])

  const onAuthenticated = (newToken: string, newUser: User) => {
    sessionStorage.setItem('orbit-token', newToken)
    setToken(newToken)
    setUser(newUser)
    setSelectedBoard(null)
  }

  const signOut = () => {
    sessionStorage.removeItem('orbit-token')
    setToken(null)
    setUser(null)
    setSelectedBoard(null)
    window.location.hash = 'home'
  }

  const toggleTheme = () => setTheme((current) => current === 'dark' ? 'light' : 'dark')

  if (authLoading) return <div className="loading-screen"><span className="brand-mark">o</span><p>Opening your workspace…</p></div>
  if (showGuestDemo && (!token || !user)) {
    return <GuestDemo theme={theme} onToggleTheme={toggleTheme} onBack={() => { setShowGuestDemo(false); window.location.hash = 'home'; window.scrollTo(0, 0) }} onContinueToAuth={(mode) => { setInitialAuthMode(mode); setShowGuestDemo(false); window.location.hash = 'auth' }} />
  }
  if (!token || !user) return <LandingPage token={token} onAuthenticated={onAuthenticated} theme={theme} onToggleTheme={toggleTheme} onTryDemo={() => { setShowGuestDemo(true); window.scrollTo(0, 0) }} initialAuthMode={initialAuthMode} />
  if (selectedBoard) return <BoardWorkspace key={selectedBoard.id} token={token} user={user} board={selectedBoard} onBack={() => setSelectedBoard(null)} onSignOut={signOut} theme={theme} onToggleTheme={toggleTheme} />
  return <Dashboard token={token} user={user} onSignOut={signOut} onOpenBoard={setSelectedBoard} theme={theme} onToggleTheme={toggleTheme} />
}

export default App
