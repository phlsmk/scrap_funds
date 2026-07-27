# Hello World — Mobile React App

A simple, mobile-friendly "Hello, World!" app built with [React](https://react.dev/) and [Vite](https://vitejs.dev/). It has a responsive layout, a waving emoji, and a tap counter — designed to look and feel good on a phone.

## Run it locally

```bash
npm install
npm run dev
```

Vite starts with `--host` enabled, so it prints two URLs — for example:

```
➜  Local:   http://localhost:5173/
➜  Network: http://192.168.1.42:5173/
```

## Open it on your phone

Your phone and computer must be on the **same Wi‑Fi network**.

1. Run `npm run dev` on your computer.
2. On your phone's browser, open the **Network** URL shown in the terminal
   (e.g. `http://192.168.1.42:5173/`).

That's it — the app loads on your phone, and edits you make hot-reload live.

## Build for production

```bash
npm run build     # outputs static files to dist/
npm run preview   # serves the built app (also on --host)
```

The `dist/` folder is plain static HTML/CSS/JS and can be hosted anywhere
(GitHub Pages, Netlify, Vercel, etc.) so you can open it from any device.

## Project structure

```
index.html        # app entry / mobile viewport meta tags
src/main.jsx      # React bootstrap
src/App.jsx       # the Hello World component
src/index.css     # responsive, mobile-first styles
```
