// The app's icons: 24×24 line drawings, coloured by the text around them.

const PATHS = {
  book:
    '<path d="M5 4h13a1 1 0 0 1 1 1v14H6a1 1 0 0 0-1 1z"/><path d="M5 20V4M9 8h6"/>',
  file:
    '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/>',
  search:
    '<circle cx="11" cy="11" r="6"/><path d="m20 20-4-4"/>',
  plus:
    '<path d="M12 5v14M5 12h14"/>',
  chev:
    '<path d="m9 6 6 6-6 6"/>',
  back:
    '<path d="m15 6-6 6 6 6"/>',
  sidebar:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  code:
    '<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 6l-3 12"/>',
  bold:
    '<path d="M7 5h6a3.5 3.5 0 0 1 0 7H7zM7 12h7a3.5 3.5 0 0 1 0 7H7z"/>',
  italic:
    '<path d="M14 5h-4M14 19h-4M15 5l-6 14"/>',
  strike:
    '<path d="M5 12h14M16 7a4 4 0 0 0-4-2c-2.5 0-4 1.2-4 3M8 16c0 1.8 1.7 3 4 3s4-1.2 4-3"/>',
  link:
    '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  check:
    '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  agenda:
    '<path d="m4 6 1.5 1.5L8 5M4 13l1.5 1.5L8 12M11 6.5h9M11 13.5h9M4 19.5h16"/>',
  collapse:
    '<path d="m7 4 5 5 5-5M7 20l5-5 5 5"/>',
  expand:
    '<path d="m7 9 5-5 5 5M7 15l5 5 5-5"/>',
  todo:
    '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  checklist:
    '<rect x="4" y="4.5" width="5.5" height="5.5" rx="1.25"/><rect x="4" y="14" width="5.5" height="5.5" rx="1.25"/><path d="M13 7.25h7M13 16.75h7"/>',
  codeblock:
    '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m9.5 9-3 3 3 3M14.5 9l3 3-3 3"/>',
  bullets:
    '<path d="M9.5 7h10.5M9.5 12h10.5M9.5 17h10.5M5 7h.01M5 12h.01M5 17h.01"/>',
  numbers:
    '<path d="M10.5 7H20M10.5 12H20M10.5 17H20M4.5 5.5 6 4.75V9.5M4.25 14.6c.2-.7.8-1.1 1.5-1.1.9 0 1.5.6 1.5 1.3 0 1.3-3 2.4-3 4.2h3.1"/>',
  moveup:
    '<path d="M12 19V6M6.5 11.5 12 6l5.5 5.5M5 3.5h14"/>',
  movedown:
    '<path d="M12 5v13M6.5 12.5 12 18l5.5-5.5M5 20.5h14"/>',
  keyboard:
    '<rect x="3" y="4" width="18" height="11" rx="2"/><path d="M7 8h.01M11 8h.01M15 8h.01M8 11.5h8M9.5 18.5 12 21l2.5-2.5"/>',
  clock:
    '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
  flag:
    '<path d="M6 21V4M6 5h11l-2 4 2 4H6"/>',
  cal:
    '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
  meta:
    '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
  copy:
    '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  download:
    '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
  close:
    '<path d="M6 6l12 12M18 6 6 18"/>',
  hash:
    '<path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16"/>',
  folder:
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  folderplus:
    '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 10.5v5M9.5 13h5"/>',
  cloudcheck:
    '<path d="M7 18h10a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7 11.2 3.5 3.5 0 0 0 7 18z"/><path d="m9.5 13.5 2 2 3.5-3.5"/>',
  cloudoff:
    '<path d="M7 18h10a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7 11.2 3.5 3.5 0 0 0 7 18z"/><path d="M4 4l16 16"/>',
  refresh:
    '<path d="M20 11a8 8 0 0 0-14.5-3.5L4 9M4 4v5h5M4 13a8 8 0 0 0 14.5 3.5L20 15M20 20v-5h-5"/>',
  alert:
    '<circle cx="12" cy="12" r="8"/><path d="M12 8v5M12 16.5v.01"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.5"/>',
  pencil:
    '<path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17z"/>',
  tree:
    '<path d="M4 5h6M8 12h12M8 18h12M6 5v13M6 12h2M6 18h2"/>',
  net:
    '<path d="M7 4H4v16h3M10.5 8H9v8h1.5M17 4h3v16h-3M13.5 8H15v8h-1.5"/>',
  sliders:
    '<path d="M6 4v16M12 4v16M18 4v16"/><circle cx="6" cy="9" r="2"/><circle cx="12" cy="15" r="2"/><circle cx="18" cy="8" r="2"/>',
  trash:
    '<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>',
  more: '<circle cx="6" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="18" cy="12" r="1"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function iconMarkup(name: IconName): string {
  return `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${PATHS[name]}</svg>`;
}

export function icon(name: IconName): SVGElement {
  const holder = document.createElement("template");
  holder.innerHTML = iconMarkup(name);
  return holder.content.firstElementChild as SVGElement;
}

/** Puts the drawing into every element that names one in `data-icon`. */
export function fillIcons(root: ParentNode = document): void {
  for (const node of root.querySelectorAll<HTMLElement>("[data-icon]")) {
    node.prepend(icon(node.dataset.icon as IconName));
    delete node.dataset.icon;
  }
}
