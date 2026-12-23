import type { SaveLocation } from '../torrent/library'
import type { CollapsedGroups, ListFilter, ListGroup, SortDir, SortKey, ViewMode } from '../torrent/list-view'

import { useCallback, useEffect, useState } from 'react'

import { LIST_GROUPS, readCollapsed, readFilter, readSort, readView, toggleCollapsed } from '../torrent/list-view'
import { SAVE_LOCATION_KEY, readGlobalDefault } from '../torrent/save-location'
import { onSettingApplied, setSetting } from '../torrent/settings-sync'

/** What the list page remembers: how the list is drawn, and where new torrents go. A change made elsewhere is followed. */
export const usePageSettings = () => {
  // a torrent headed for the folder still lands in browser storage first, and moves when it finishes
  const [defaultLocation, setDefaultLocation] = useState<SaveLocation>(() => {
    try { return readGlobalDefault((k) => localStorage.getItem(k)) } catch { return 'browser' }
  })
  const [listFilter, setListFilter] = useState<ListFilter>(() => readFilter((k) => localStorage.getItem(k)))
  const [listView, setListView] = useState<ViewMode>(() => readView((k) => localStorage.getItem(k)))
  const [listSort, setListSort] = useState(() => readSort((k) => localStorage.getItem(k)))
  const [collapsedGroups, setCollapsedGroups] = useState<CollapsedGroups>(() => readCollapsed((k) => localStorage.getItem(k)))

  const chooseFilter = (filter: ListFilter) => {
    setListFilter(filter)
    void setSetting('listFilter', filter)
  }
  const chooseView = (view: ViewMode) => {
    setListView(view)
    void setSetting('listView', view)
  }
  const chooseSort = (key: SortKey, dir: SortDir) => {
    setListSort({ key, dir })
    void setSetting('listSort', { key, dir })
  }
  const chooseDefaultLocation = (location: SaveLocation) => {
    setDefaultLocation(location)
    if (location === 'browser' || location === 'folder') void setSetting('saveLocation', location)
  }
  const toggleGroup = useCallback((group: ListGroup) => {
    const next = toggleCollapsed(collapsedGroups, group)
    setCollapsedGroups(next)
    void setSetting('listCollapsed', LIST_GROUPS.filter((g) => next.has(g)))
  }, [collapsedGroups])

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      // a null key is the whole storage cleared
      if (event.key !== SAVE_LOCATION_KEY && event.key !== null) return
      try { setDefaultLocation(readGlobalDefault((k) => localStorage.getItem(k))) } catch {}
    }
    window.addEventListener('storage', changed)
    const offLoc = onSettingApplied('saveLocation', setDefaultLocation)
    const offFilter = onSettingApplied('listFilter', setListFilter)
    const offView = onSettingApplied('listView', setListView)
    const offSort = onSettingApplied('listSort', setListSort)
    const offCollapsed = onSettingApplied('listCollapsed', (groups) => setCollapsedGroups(new Set(groups)))
    return () => {
      window.removeEventListener('storage', changed)
      offLoc(); offFilter(); offView(); offSort(); offCollapsed()
    }
  }, [])

  return {
    defaultLocation, chooseDefaultLocation, listFilter, chooseFilter, listView, chooseView, listSort, chooseSort, collapsedGroups, toggleGroup,
  }
}
