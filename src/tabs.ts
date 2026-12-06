export type TabId = 'record' | 'link' | 'history';

export interface AppTab {
  id: TabId;
  label: string;
}

/**
 * Single source of truth for primary workspace navigation tabs.
 * Adding Section C ("Live") later requires only adding one entry here.
 */
export const WORKSPACE_TABS: AppTab[] = [
  { id: 'record', label: 'Record' },
  { id: 'link', label: 'From link' },
  { id: 'history', label: 'History' },
];
