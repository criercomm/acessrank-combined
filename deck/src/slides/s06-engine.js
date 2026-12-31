// S06 — headline, one paragraph and three open figures.
import { gsap, T } from '@lib/motion/ease.js'
import { Stagger } from '@lib/motion/stagger.js'
import { el } from '@lib/util/dom.js'
import { heading, tile } from '../components/ui.js'

export default {
  id: 's06', title: 'Engine', transition: 'fade',
  get notes() { return this._notes },
  build(root, ctx) {
    const { copy, sound } = ctx
    const C = copy.s06
    this._notes = C.notes
    const title = heading(C.title, { tag: 'h2', cls: 'h-statement s06-title' })
    const lede = el('p', { class: 's06-lede', text: C.lede })
    const tiles = C.tiles.map((t) => tile(t, { sound, size: 'l' }))
    root.append(el('div', { class: 's06-copy' }, title.el, lede), el('div', { class: 's06-grid' }, ...tiles.map((t) => t.el)))
    this.els = { title, lede, tiles }
    // La rejilla y la columna derecha arrancan al 46 % o bajo el copy, lo que quede más abajo: en ventanas bajas el lede
    // (4 líneas) llegaba más allá del 46 % y las tiles lo pisaban. En modo compacto van en flujo y no se tocan.
    const grid = root.querySelector('.s06-grid'), copyEl = root.querySelector('.s06-copy')
    // The lede's right edge follows the headline's longest rendered line, so copy and title read as one block
    // on wide viewports instead of the paragraph running past the headline. Compact mode lets it fill the column.
    const fitLede = () => {
      lede.style.maxWidth = ''; return // the lede now spans the whole column, like the headline
      if (getComputedStyle(grid).position !== 'absolute') { lede.style.maxWidth = ''; return }
      // Measure the words, not the line wrappers: .h-line is a block that spans the whole column.
      const box = title.el.getBoundingClientRect()
      const words = Array.from(title.el.querySelectorAll('.kt-word'))
      const rects = words.length ? words.map((w) => w.getBoundingClientRect()) : (() => { const r = document.createRange(); r.selectNodeContents(title.el); return Array.from(r.getClientRects()).filter((x) => x.width < box.width * .98) })()
      if (!rects.length) return
      const width = Math.max(...rects.map((r) => r.right)) - box.left
      if (width > 200) lede.style.maxWidth = Math.round(width) + 'px'
    }
    this.fitLede = fitLede
    this.place = () => {
      fitLede()
      if (getComputedStyle(grid).position !== 'absolute') { grid.style.top = ''; return }
      // Si al 46 % se comerían el pie (tiles estrechas a 1024), suben hacia el copy, nunca por encima de él.
      // Always the same gap under the copy, whatever the window height (the old 46 % rule left a hole on tall windows).
      const top = copyEl.offsetTop + copyEl.offsetHeight + 24
      grid.style.top = top + 'px'
    }
    window.addEventListener('resize', this.place)
    document.fonts?.ready.then(this.place)
    requestAnimationFrame(this.place)
    gsap.set([lede, ...tiles.map((t) => t.el)], { opacity: 0 })
  },
  enter(ctx) {
    this.place?.()
    // The headline's letters animate in; measure again once they have settled so the lede edge is exact.
    clearTimeout(this._fitTimer); this._fitTimer = setTimeout(() => { this.fitLede?.(); this.place?.() }, 2600)
    const { title, lede, tiles } = this.els
    this.tl?.kill()
    const tl = gsap.timeline()
    tl.add(() => title.restart(), .2)
    tl.add(Stagger([lede], { dur: T[4], y: 8 }), 1)
    tl.add(Stagger(tiles.map((t) => t.el), { dur: T[4], y: 16, delay: 100 }), .8)
    tiles.forEach((t, i) => tl.add(() => t.play(), 1 + i * .2))
    this.tl = tl
  },
  leave() { this.tl?.kill() },
}
