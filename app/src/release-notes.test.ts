import { it, expect } from 'vitest'
import { desktopNotesFor, parseReleaseNotes, webNotesFor } from './release-notes-data.js'
import web from './release-notes.json'
import desktop from './desktop-release-notes.json'
import pkg from '../../desktop/package.json'
it('accepts bounded plain text notes and rejects malformed or oversized documents', () => {
  const valid = {id:'a',date:'today',title:'Changes',changes:['New feature'],desktopVersion:'0.1.159'}
  expect(parseReleaseNotes(valid)).toEqual(valid)
  for (const value of [null,{}, {...valid,changes:[]},{...valid,changes:['x'.repeat(1001)]},{...valid,desktopVersion:123}]) expect(parseReleaseNotes(value)).toBeUndefined()
})

it('keeps the web summary separate from every published desktop version', () => {
  expect(webNotesFor(web)).toEqual(web)
  expect(desktopNotesFor(desktop, pkg.version)?.desktopVersion).toBe(pkg.version)
  for (const record of desktop) {
    const notes = desktopNotesFor(desktop, 'v' + record.desktopVersion)
    expect(notes).toEqual({ ...record, id: 'desktop-' + record.desktopVersion })
    expect(webNotesFor(notes)).toBeUndefined()
  }
})

it('does not guess from a nearby version, a duplicate or a web summary', () => {
  const record = desktop[0]!
  expect(desktopNotesFor(desktop, '0.0.0')).toBeUndefined()
  expect(desktopNotesFor([record, record], record.desktopVersion)).toBeUndefined()
  expect(desktopNotesFor(web, record.desktopVersion)).toBeUndefined()
  expect(desktopNotesFor([{ ...record, changes: [] }], record.desktopVersion)).toBeUndefined()
})
