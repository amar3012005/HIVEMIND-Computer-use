/**
 * Turns what the computer's accessibility layer reports into the shared shape:
 * one set of role names for macOS and Linux, parents before children, loose
 * text put back where it stands, and empty layout boxes left out.
 */
import type { Element } from '../core/types.js'

export interface RawNode {
  element_index?: number
  element_token?: string
  role: string
  subrole?: string
  label?: string
  value?: string
  description?: string
  actions?: string[]
  enabled?: boolean
  checked?: boolean | string
  selected?: boolean
  expanded?: boolean
  parent_index?: number
  frame?: { x: number; y: number; w: number; h: number }
  unlabelled?: boolean
}

const ROLES: Record<string, string> = {
  'push button': 'button', 'toggle button': 'button', 'check box': 'checkbox', 'radio button': 'radio', 'combo box': 'combobox',
  entry: 'textbox', 'password text': 'password', 'menu item': 'menuitem', menu: 'menuitem', 'check menu item': 'menuitem',
  'radio menu item': 'menuitem', 'menu bar': 'menubar', 'page tab': 'tab', 'page tab list': 'tablist', 'list item': 'listitem',
  'document web': 'document', 'document frame': 'document', frame: 'window', 'file chooser': 'dialog', 'table row': 'row',
  'table cell': 'cell', 'tree item': 'treeitem', 'spin button': 'spinbutton', 'scroll bar': 'scrollbar', 'tool bar': 'toolbar',
  'status bar': 'status', 'internal frame': 'iframe', label: 'text', static: 'text', paragraph: 'group', panel: 'group',
  section: 'group', filler: 'group', grouping: 'group', 'scroll pane': 'group', 'layered pane': 'group', 'root pane': 'group',
  AXButton: 'button', AXMenuButton: 'button', AXTextField: 'textbox', AXTextArea: 'textbox', AXSecureTextField: 'password',
  AXSearchField: 'searchbox', AXStaticText: 'text', AXCheckBox: 'checkbox', AXSwitch: 'switch', AXRadioButton: 'radio',
  AXPopUpButton: 'combobox', AXComboBox: 'combobox', AXLink: 'link', AXImage: 'image', AXWindow: 'window', AXSheet: 'sheet',
  AXDialog: 'dialog', AXGroup: 'group', AXSplitGroup: 'group', AXScrollArea: 'group', AXLayoutArea: 'group', AXRow: 'row',
  AXCell: 'cell', AXTable: 'table', AXOutline: 'table', AXList: 'list', AXMenuBar: 'menubar', AXMenuBarItem: 'menuitem',
  AXMenu: 'menu', AXMenuItem: 'menuitem', AXSlider: 'slider', AXWebArea: 'document', AXHeading: 'heading', AXTabGroup: 'tablist',
  AXToolbar: 'toolbar', AXIncrementor: 'spinbutton', AXDisclosureTriangle: 'button',
}

const ACTIONABLE = new Set(['button', 'textbox', 'password', 'checkbox', 'radio', 'combobox', 'menuitem', 'tab', 'link', 'option', 'treeitem', 'slider', 'spinbutton', 'searchbox', 'switch'])
/** Clickable only when they have a name to know them by. */
const NAMED_ACTIONABLE = new Set(['listitem', 'row', 'cell', 'image', 'heading'])
const MAC_WINDOW_BUTTONS: Record<string, string> = { AXCloseButton: 'close window', AXMinimizeButton: 'minimise window', AXFullScreenButton: 'full screen', AXZoomButton: 'zoom window' }
const FIELDS = new Set(['textbox', 'password', 'searchbox', 'combobox', 'spinbutton', 'slider'])

export function roleOf(raw: RawNode): string {
  if (raw.subrole === 'AXSecureTextField') return 'password'
  if (raw.subrole === 'AXDialog' || raw.subrole === 'AXSystemDialog') return 'dialog'
  // On Linux an editable box is "text"; static text arrives separately, without a handle.
  if (raw.role === 'text') return raw.element_token ? 'textbox' : 'text'
  return ROLES[raw.role] ?? raw.role.replace(/^AX/, '').toLowerCase()
}

const clean = (text: string | undefined): string => (text ?? '').replace(/￼/g, '').trim()

interface Node {
  raw: RawNode
  role: string
  name: string
  index: number
  children: Node[]
}

export function toElements(elements: RawNode[], texts: RawNode[]): Element[] {
  const byIndex = new Map<number, Node>()
  const nodes: Node[] = elements.map((raw, i) => {
    const role = roleOf(raw)
    let name = clean(raw.label)
    // macOS reports a text box's content as its label.
    if (FIELDS.has(role) && name && raw.value !== undefined && name === clean(raw.value)) name = ''
    if (!name) name = MAC_WINDOW_BUTTONS[raw.subrole ?? ''] ?? (role === 'textbox' || role === 'password' ? '' : clean(raw.description).slice(0, 120))
    const node: Node = { raw, role, name, index: raw.element_index ?? i, children: [] }
    byIndex.set(node.index, node)
    return node
  })

  const roots: Node[] = []
  for (const node of [...nodes].sort((a, b) => a.index - b.index)) {
    const parent = node.raw.parent_index === undefined ? undefined : byIndex.get(node.raw.parent_index)
    if (parent && parent !== node) parent.children.push(node)
    else roots.push(node)
  }

  // Put each piece of loose text among its siblings, before the first one that stands below or after it.
  for (const raw of texts) {
    const name = clean(raw.label) || clean(raw.value)
    if (!name) continue
    const role = roleOf(raw)
    const parent = raw.parent_index === undefined ? undefined : byIndex.get(raw.parent_index)
    const list = parent ? parent.children : roots
    if (parent && parent.name === name) continue
    if (list.some(n => n.name === name && (n.role === 'text' || n.role === role))) continue
    const node: Node = { raw, role: role === 'window' ? 'text' : role, name, index: -1, children: [] }
    if (role === 'window') continue
    const f = raw.frame
    const at = f ? list.findIndex(n => n.raw.frame && (n.raw.frame.y > f.y + f.h / 2 || (Math.abs(n.raw.frame.y - f.y) <= f.h / 2 && n.raw.frame.x > f.x))) : -1
    if (at < 0) list.push(node)
    else list.splice(at, 0, node)
  }

  const out: Element[] = []
  const emit = (node: Node, parent: number): void => {
    const { raw, role, name } = node
    // An unnamed layout box says nothing and only hides what is inside it.
    if (!name && (role === 'group' || role === 'generic') && !clean(raw.value)) {
      for (const child of node.children) emit(child, parent)
      return
    }
    const secret = role === 'password'
    const states: string[] = []
    if (raw.enabled === false) states.push('disabled')
    if (raw.checked === true || raw.checked === 'true') states.push('checked')
    if (raw.selected) states.push('selected')
    if (raw.expanded) states.push('expanded')
    const clickable = (raw.actions?.length ?? 0) > 0
    const actionable = !!raw.element_token && (ACTIONABLE.has(role) || (NAMED_ACTIONABLE.has(role) && !!name && clickable))
    let value = secret ? (raw.value ? '•' : '') : raw.value
    if ((role === 'checkbox' || role === 'radio') && value !== undefined) {
      if ((value === '1' || value === 'true') && !states.includes('checked')) states.push('checked')
      value = undefined
    }
    const element: Element = {
      handle: raw.element_token ?? '',
      role,
      name,
      states,
      actionable,
      parent,
      ...(value !== undefined && role !== 'scrollbar' ? { value } : {}),
      ...(secret ? { secret: true } : {}),
      ...(raw.frame ? { frame: raw.frame } : {}),
    }
    if (role === 'scrollbar') return
    const at = out.push(element) - 1
    for (const child of node.children) emit(child, at)
  }
  for (const root of roots) emit(root, -1)
  return out
}
