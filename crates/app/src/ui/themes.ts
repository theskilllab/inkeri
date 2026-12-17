// The colour themes to choose from. The colours themselves are in
// `themes.css`; the ones here are for the small pictures in the settings.

export interface Theme {
  id: string;
  name: string;
  group: string;
  /** Null for the one that follows the device. */
  scheme: "light" | "dark" | null;
  /** Background, sidebar, text and accent. */
  colours: [string, string, string, string];
}

const halves = (light: string, dark: string) => `linear-gradient(90deg, ${light} 50%, ${dark} 50%)`;

export const THEMES = [
  { id: "system", name: "System", group: "Default", scheme: null, colours: [halves("#fbfcfd", "#0f1418"), halves("#f1f3f5", "#11171c"), "#8a949d", "#0b6b6b"] },
  { id: "light", name: "Light", group: "Default", scheme: "light", colours: ["#fbfcfd", "#f1f3f5", "#1a2027", "#0b6b6b"] },
  { id: "dark", name: "Dark", group: "Default", scheme: "dark", colours: ["#0f1418", "#11171c", "#e5e9ed", "#5fcfc4"] },
  { id: "rose-pine", name: "Rosé Pine", group: "Rosé Pine", scheme: "dark", colours: ["#191724", "#1f1d2e", "#e0def4", "#c4a7e7"] },
  { id: "rose-pine-moon", name: "Moon", group: "Rosé Pine", scheme: "dark", colours: ["#232136", "#2a273f", "#e0def4", "#c4a7e7"] },
  { id: "rose-pine-dawn", name: "Dawn", group: "Rosé Pine", scheme: "light", colours: ["#faf4ed", "#f2e9e1", "#575279", "#286983"] },
  { id: "catppuccin-latte", name: "Latte", group: "Catppuccin", scheme: "light", colours: ["#eff1f5", "#e6e9ef", "#4c4f69", "#8839ef"] },
  { id: "catppuccin-frappe", name: "Frappé", group: "Catppuccin", scheme: "dark", colours: ["#303446", "#292c3c", "#c6d0f5", "#ca9ee6"] },
  { id: "catppuccin-macchiato", name: "Macchiato", group: "Catppuccin", scheme: "dark", colours: ["#24273a", "#1e2030", "#cad3f5", "#c6a0f6"] },
  { id: "catppuccin-mocha", name: "Mocha", group: "Catppuccin", scheme: "dark", colours: ["#1e1e2e", "#181825", "#cdd6f4", "#cba6f7"] },
] as const satisfies readonly Theme[];

export type ThemeMode = (typeof THEMES)[number]["id"];

export const isTheme = (id: unknown): id is ThemeMode => THEMES.some((theme) => theme.id === id);
