import { useState } from 'react'
import DispatchApp from './DispatchApp'
import DriverApp from './DriverApp'

export default function App() {
  const initialTab = window.location.pathname.startsWith('/driver') ? 'driver' : 'dispatch'
  const [tab, setTab] = useState<'dispatch' | 'driver'>(initialTab)

  function switchTab(next: 'dispatch' | 'driver') {
    setTab(next)
    window.history.replaceState(null, '', next === 'driver' ? '/driver' : '/dispatch')
  }

  return (
    <>
      <div className="topbar">
        <strong>Live Fleet Dispatch Console</strong>
        <nav>
          <button
            className={`btn ${tab === 'dispatch' ? 'primary' : ''}`}
            onClick={() => switchTab('dispatch')}
          >
            Dispatcher
          </button>
          <button
            className={`btn ${tab === 'driver' ? 'primary' : ''}`}
            onClick={() => switchTab('driver')}
          >
            Driver App
          </button>
        </nav>
      </div>
      {tab === 'dispatch' ? <DispatchApp /> : <DriverApp />}
    </>
  )
}
