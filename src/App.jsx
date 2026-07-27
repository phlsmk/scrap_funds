import { useState } from 'react'

export default function App() {
  const [count, setCount] = useState(0)

  return (
    <main className="app">
      <div className="card">
        <div className="wave" role="img" aria-label="Waving hand">👋</div>
        <h1>Hello, World!</h1>
        <p>This is a React app running on your phone.</p>

        <button className="tap" onClick={() => setCount((c) => c + 1)}>
          Tapped {count} {count === 1 ? 'time' : 'times'}
        </button>
      </div>

      <footer className="footer">Built with React + Vite</footer>
    </main>
  )
}
