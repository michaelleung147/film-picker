# Film picker

A personal "what should I watch tonight" page. It reads a Letterboxd export, learns taste from everything logged (rated or not), and picks a film that fits a mood and is streaming on chosen UK services right now.

- Data: TMDB API (free, non-commercial). Streaming availability by JustWatch, via TMDB.
- Everything (Letterboxd history, TMDB token) stays in the browser's localStorage. Nothing is stored in this repo.
- Static files only: `index.html`, `core.js` (taste and scoring logic), `app.js` (TMDB calls and UI).

This product uses the TMDB API but is not endorsed or certified by TMDB.
