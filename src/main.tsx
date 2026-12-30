import React from 'react'
import ReactDOM from 'react-dom/client'
import 'katex/dist/katex.min.css'
import App from './App'
import './styles.css'

interface ErrorBoundaryState {
  error: Error | null
}

/**
 * Last-resort recovery UI. Without a boundary, one malformed render (e.g. a
 * corrupt stored transcript) makes React unmount the whole tree and the user
 * only sees a white window with no way to reset settings.
 */
class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error) {
    console.error('[ui] render failed', error)
  }

  private resetLocalUiState = () => {
    try {
      for (const key of [
        'besides.settings.v1',
        'besides.theme.v1',
        'besides.starters.v1',
        'besides.heartspeech.v1',
      ]) {
        localStorage.removeItem(key)
      }
    } catch {
      // ignore storage errors while recovering
    }
    window.location.reload()
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 14,
          padding: 24,
          fontFamily: 'system-ui, sans-serif',
          background: '#1c1d22',
          color: '#eee',
        }}
      >
        <h1 style={{ fontSize: 18, margin: 0 }}>界面渲染出错了</h1>
        <p style={{ maxWidth: 520, fontSize: 13, opacity: 0.8, textAlign: 'center' }}>
          {this.state.error.message || '未知错误'}
        </p>
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ padding: '8px 14px', cursor: 'pointer' }}
          >
            重新加载
          </button>
          <button
            type="button"
            onClick={this.resetLocalUiState}
            style={{ padding: '8px 14px', cursor: 'pointer' }}
            title="不会删除历史对话；只重置设置、主题和开场白缓存"
          >
            重置本地设置并重新加载
          </button>
        </div>
      </div>
    )
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
)
