# neria.dev

Personal site of Neria Tzidkani, served at [neria.dev](https://neria.dev).

Static site built with [Astro](https://astro.build).

## Develop

```sh
npm install
npm run dev      # local server with reload
npm run build    # writes the site to dist/
npm run preview  # serves dist/
```

## Deploy

Every push to `main` runs `.github/workflows/deploy.yml`, which builds the site
and force-pushes `dist/` to the `docs` branch. GitHub Pages serves the root of
`docs`. `public/CNAME` carries the custom domain into each build.

Do not commit to `docs` by hand: the next build replaces it.

## Layout

```
src/pages/index.astro   the page
src/styles/page.css     the typewriter theme
src/scripts/ink.js      ink drops on the paper (canvas)
src/scripts/typewriter.js  the typed headline and the sheet
public/                 files copied to the site as they are
```
