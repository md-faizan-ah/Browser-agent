import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export interface IconSourceRef {
  pack: 'lucide' | 'tabler-outline' | 'tabler-filled' | 'material-filled' | 'material-outlined';
  name: string;
}

export interface IconConceptDef {
  label: string;
  directional?: boolean;
  isDropdownTrigger?: boolean;
  expandedHint?: boolean;
  sources: IconSourceRef[];
}

export interface LoadedIconSample {
  label: string;
  key: string;
  pack: IconSourceRef['pack'];
  directional: boolean;
  isDropdownTrigger: boolean;
  expandedHint?: boolean;
  svg: string;
}

/**
 * Curated canonical web-UI icon concepts mapped directly to official SVG packs
 * installed in node_modules (lucide-static, @tabler/icons, @material-design-icons/svg).
 */
export const ICON_CONCEPTS: IconConceptDef[] = [
  // Directional / Dropdown indicators (evaluated with orientation-preserving Stage 1 bitmap matcher)
  {
    label: 'dropdown arrow',
    directional: true,
    isDropdownTrigger: true,
    sources: [
      { pack: 'lucide', name: 'chevron-down' },
      { pack: 'tabler-outline', name: 'chevron-down' },
      { pack: 'tabler-filled', name: 'caret-down' },
      { pack: 'tabler-outline', name: 'caret-down' },
      { pack: 'material-filled', name: 'expand_more' },
      { pack: 'material-filled', name: 'keyboard_arrow_down' },
      { pack: 'material-filled', name: 'arrow_drop_down' },
      { pack: 'lucide', name: 'chevrons-up-down' },
    ],
  },
  {
    label: 'up arrow',
    directional: true,
    expandedHint: true,
    sources: [
      { pack: 'lucide', name: 'chevron-up' },
      { pack: 'tabler-outline', name: 'chevron-up' },
      { pack: 'material-filled', name: 'expand_less' },
      { pack: 'material-filled', name: 'keyboard_arrow_up' },
      { pack: 'material-filled', name: 'arrow_drop_up' },
      { pack: 'lucide', name: 'arrow-up' },
      { pack: 'tabler-outline', name: 'arrow-up' },
    ],
  },
  {
    label: 'back arrow',
    directional: true,
    sources: [
      { pack: 'lucide', name: 'chevron-left' },
      { pack: 'tabler-outline', name: 'chevron-left' },
      { pack: 'material-filled', name: 'keyboard_arrow_left' },
      { pack: 'lucide', name: 'arrow-left' },
      { pack: 'tabler-outline', name: 'arrow-left' },
    ],
  },
  {
    label: 'next arrow',
    directional: true,
    sources: [
      { pack: 'lucide', name: 'chevron-right' },
      { pack: 'tabler-outline', name: 'chevron-right' },
      { pack: 'tabler-filled', name: 'caret-right' },
      { pack: 'material-filled', name: 'keyboard_arrow_right' },
      { pack: 'lucide', name: 'arrow-right' },
      { pack: 'tabler-outline', name: 'arrow-right' },
    ],
  },
  {
    label: 'down arrow',
    directional: true,
    sources: [
      { pack: 'lucide', name: 'arrow-down' },
      { pack: 'tabler-outline', name: 'arrow-down' },
    ],
  },

  // Common UI action & navigation icons (Stage 1 bitmap + Stage 2 CLIP fallback)
  {
    label: 'close',
    sources: [
      { pack: 'lucide', name: 'x' },
      { pack: 'tabler-outline', name: 'x' },
      { pack: 'material-filled', name: 'close' },
    ],
  },
  {
    label: 'add',
    sources: [
      { pack: 'lucide', name: 'plus' },
      { pack: 'tabler-outline', name: 'plus' },
      { pack: 'tabler-outline', name: 'circle-plus' },
      { pack: 'material-filled', name: 'add' },
      { pack: 'material-outlined', name: 'add_circle_outline' },
    ],
  },
  {
    label: 'remove',
    sources: [
      { pack: 'lucide', name: 'minus' },
      { pack: 'tabler-outline', name: 'minus' },
      { pack: 'tabler-outline', name: 'circle-minus' },
      { pack: 'material-filled', name: 'remove' },
      { pack: 'material-outlined', name: 'remove_circle_outline' },
    ],
  },
  {
    label: 'search',
    sources: [
      { pack: 'lucide', name: 'search' },
      { pack: 'tabler-outline', name: 'search' },
      { pack: 'material-filled', name: 'search' },
    ],
  },
  {
    label: 'shopping cart',
    sources: [
      { pack: 'lucide', name: 'shopping-cart' },
      { pack: 'tabler-outline', name: 'shopping-cart' },
      { pack: 'tabler-filled', name: 'shopping-cart' },
      { pack: 'material-filled', name: 'shopping_cart' },
      { pack: 'material-outlined', name: 'shopping_cart' },
      { pack: 'lucide', name: 'shopping-bag' },
      { pack: 'tabler-outline', name: 'shopping-bag' },
      { pack: 'material-filled', name: 'shopping_bag' },
    ],
  },
  {
    label: 'delete',
    sources: [
      { pack: 'lucide', name: 'trash-2' },
      { pack: 'lucide', name: 'trash' },
      { pack: 'tabler-outline', name: 'trash' },
      { pack: 'tabler-filled', name: 'trash' },
      { pack: 'material-filled', name: 'delete' },
      { pack: 'material-outlined', name: 'delete' },
    ],
  },
  {
    label: 'menu',
    sources: [
      { pack: 'lucide', name: 'menu' },
      { pack: 'tabler-outline', name: 'menu-2' },
      { pack: 'material-filled', name: 'menu' },
    ],
  },
  {
    label: 'more options',
    sources: [
      { pack: 'lucide', name: 'more-vertical' },
      { pack: 'lucide', name: 'more-horizontal' },
      { pack: 'tabler-outline', name: 'dots-vertical' },
      { pack: 'tabler-outline', name: 'dots' },
      { pack: 'material-filled', name: 'more_vert' },
      { pack: 'material-filled', name: 'more_horiz' },
    ],
  },
  {
    label: 'user account',
    sources: [
      { pack: 'lucide', name: 'user' },
      { pack: 'lucide', name: 'circle-user' },
      { pack: 'lucide', name: 'circle-user-round' },
      { pack: 'tabler-outline', name: 'user' },
      { pack: 'tabler-outline', name: 'user-circle' },
      { pack: 'tabler-filled', name: 'user' },
      { pack: 'material-filled', name: 'person' },
      { pack: 'material-outlined', name: 'person' },
      { pack: 'material-outlined', name: 'person_outline' },
      { pack: 'material-filled', name: 'account_circle' },
      { pack: 'material-outlined', name: 'account_circle' },
    ],
  },
  {
    label: 'settings',
    sources: [
      { pack: 'lucide', name: 'settings' },
      { pack: 'tabler-outline', name: 'settings' },
      { pack: 'tabler-filled', name: 'settings' },
      { pack: 'material-filled', name: 'settings' },
      { pack: 'material-outlined', name: 'settings' },
    ],
  },
  {
    label: 'filter',
    sources: [
      { pack: 'lucide', name: 'filter' },
      { pack: 'lucide', name: 'sliders-horizontal' },
      { pack: 'tabler-outline', name: 'filter' },
      { pack: 'tabler-filled', name: 'filter' },
      { pack: 'material-filled', name: 'filter_alt' },
      { pack: 'material-filled', name: 'filter_list' },
      { pack: 'material-filled', name: 'tune' },
    ],
  },
  {
    label: 'notifications',
    sources: [
      { pack: 'lucide', name: 'bell' },
      { pack: 'tabler-outline', name: 'bell' },
      { pack: 'tabler-filled', name: 'bell' },
      { pack: 'material-filled', name: 'notifications' },
      { pack: 'material-outlined', name: 'notifications' },
    ],
  },
  {
    label: 'favorite',
    sources: [
      { pack: 'lucide', name: 'heart' },
      { pack: 'tabler-outline', name: 'heart' },
      { pack: 'tabler-filled', name: 'heart' },
      { pack: 'material-filled', name: 'favorite' },
      { pack: 'material-filled', name: 'favorite_border' },
    ],
  },
  {
    label: 'star',
    sources: [
      { pack: 'lucide', name: 'star' },
      { pack: 'tabler-outline', name: 'star' },
      { pack: 'tabler-filled', name: 'star' },
      { pack: 'material-filled', name: 'star' },
    ],
  },
  {
    label: 'bookmark',
    sources: [
      { pack: 'lucide', name: 'bookmark' },
      { pack: 'tabler-outline', name: 'bookmark' },
      { pack: 'tabler-filled', name: 'bookmark' },
      { pack: 'material-filled', name: 'bookmark' },
      { pack: 'material-outlined', name: 'bookmark' },
    ],
  },
  {
    label: 'share',
    sources: [
      { pack: 'lucide', name: 'share-2' },
      { pack: 'lucide', name: 'share' },
      { pack: 'tabler-outline', name: 'share' },
      { pack: 'material-filled', name: 'share' },
    ],
  },
  {
    label: 'edit',
    sources: [
      { pack: 'lucide', name: 'pencil' },
      { pack: 'tabler-outline', name: 'pencil' },
      { pack: 'tabler-filled', name: 'pencil' },
      { pack: 'material-filled', name: 'edit' },
      { pack: 'material-outlined', name: 'edit' },
    ],
  },
  {
    label: 'copy',
    sources: [
      { pack: 'lucide', name: 'copy' },
      { pack: 'tabler-outline', name: 'copy' },
      { pack: 'material-filled', name: 'content_copy' },
      { pack: 'material-outlined', name: 'content_copy' },
    ],
  },
  {
    label: 'download',
    sources: [
      { pack: 'lucide', name: 'download' },
      { pack: 'tabler-outline', name: 'download' },
      { pack: 'material-filled', name: 'file_download' },
    ],
  },
  {
    label: 'upload',
    sources: [
      { pack: 'lucide', name: 'upload' },
      { pack: 'tabler-outline', name: 'upload' },
      { pack: 'material-filled', name: 'file_upload' },
    ],
  },
  {
    label: 'refresh',
    sources: [
      { pack: 'lucide', name: 'refresh-cw' },
      { pack: 'tabler-outline', name: 'refresh' },
      { pack: 'material-filled', name: 'refresh' },
    ],
  },
  {
    label: 'home',
    sources: [
      { pack: 'lucide', name: 'home' },
      { pack: 'tabler-outline', name: 'home' },
      { pack: 'tabler-filled', name: 'home' },
      { pack: 'material-filled', name: 'home' },
      { pack: 'material-outlined', name: 'home' },
    ],
  },
  {
    label: 'lock',
    sources: [
      { pack: 'lucide', name: 'lock' },
      { pack: 'tabler-outline', name: 'lock' },
      { pack: 'tabler-filled', name: 'lock' },
      { pack: 'material-filled', name: 'lock' },
    ],
  },
  {
    label: 'visibility',
    sources: [
      { pack: 'lucide', name: 'eye' },
      { pack: 'tabler-outline', name: 'eye' },
      { pack: 'material-filled', name: 'visibility' },
      { pack: 'lucide', name: 'eye-off' },
      { pack: 'material-filled', name: 'visibility_off' },
    ],
  },
  {
    label: 'calendar',
    sources: [
      { pack: 'lucide', name: 'calendar' },
      { pack: 'tabler-outline', name: 'calendar' },
      { pack: 'material-filled', name: 'calendar_today' },
    ],
  },
  {
    label: 'clock',
    sources: [
      { pack: 'lucide', name: 'clock' },
      { pack: 'tabler-outline', name: 'clock' },
      { pack: 'material-filled', name: 'schedule' },
    ],
  },
  {
    label: 'location',
    sources: [
      { pack: 'lucide', name: 'map-pin' },
      { pack: 'tabler-outline', name: 'map-pin' },
      { pack: 'material-filled', name: 'location_on' },
      { pack: 'material-outlined', name: 'location_on' },
    ],
  },
  {
    label: 'mail',
    sources: [
      { pack: 'lucide', name: 'mail' },
      { pack: 'tabler-outline', name: 'mail' },
      { pack: 'tabler-filled', name: 'mail' },
      { pack: 'material-filled', name: 'mail' },
    ],
  },
  {
    label: 'phone',
    sources: [
      { pack: 'lucide', name: 'phone' },
      { pack: 'tabler-outline', name: 'phone' },
      { pack: 'material-filled', name: 'phone' },
    ],
  },
  {
    label: 'check',
    sources: [
      { pack: 'lucide', name: 'check' },
      { pack: 'tabler-outline', name: 'check' },
      { pack: 'material-filled', name: 'check' },
    ],
  },
  {
    label: 'info',
    sources: [
      { pack: 'lucide', name: 'info' },
      { pack: 'tabler-outline', name: 'info-circle' },
      { pack: 'material-filled', name: 'info' },
      { pack: 'material-outlined', name: 'info' },
    ],
  },
  {
    label: 'help',
    sources: [
      { pack: 'lucide', name: 'help-circle' },
      { pack: 'tabler-outline', name: 'help' },
      { pack: 'material-filled', name: 'help_outline' },
    ],
  },
  {
    label: 'external link',
    sources: [
      { pack: 'lucide', name: 'external-link' },
      { pack: 'tabler-outline', name: 'external-link' },
      { pack: 'material-filled', name: 'open_in_new' },
    ],
  },
  {
    label: 'play',
    sources: [
      { pack: 'lucide', name: 'play' },
      { pack: 'tabler-outline', name: 'player-play' },
      { pack: 'tabler-filled', name: 'player-play' },
      { pack: 'material-filled', name: 'play_arrow' },
    ],
  },
  {
    label: 'pause',
    sources: [
      { pack: 'lucide', name: 'pause' },
      { pack: 'tabler-outline', name: 'player-pause' },
      { pack: 'material-filled', name: 'pause' },
    ],
  },
  {
    label: 'volume',
    sources: [
      { pack: 'lucide', name: 'volume-2' },
      { pack: 'material-filled', name: 'volume_up' },
      { pack: 'lucide', name: 'volume-x' },
      { pack: 'material-filled', name: 'volume_off' },
    ],
  },
  {
    label: 'microphone',
    sources: [
      { pack: 'lucide', name: 'mic' },
      { pack: 'tabler-outline', name: 'microphone' },
      { pack: 'tabler-filled', name: 'microphone' },
      { pack: 'material-filled', name: 'mic' },
      { pack: 'material-outlined', name: 'mic' },
    ],
  },
  {
    label: 'zoom in',
    sources: [
      { pack: 'lucide', name: 'zoom-in' },
      { pack: 'tabler-outline', name: 'zoom-in' },
      { pack: 'material-filled', name: 'zoom_in' },
    ],
  },
  {
    label: 'zoom out',
    sources: [
      { pack: 'lucide', name: 'zoom-out' },
      { pack: 'tabler-outline', name: 'zoom-out' },
      { pack: 'material-filled', name: 'zoom_out' },
    ],
  },
  {
    label: 'fullscreen',
    sources: [
      { pack: 'lucide', name: 'maximize' },
      { pack: 'material-filled', name: 'fullscreen' },
      { pack: 'lucide', name: 'minimize' },
      { pack: 'material-filled', name: 'fullscreen_exit' },
    ],
  },
];

function resolvePackDirs(): Record<IconSourceRef['pack'], string | null> {
  const safePkgDir = (pkgJsonSubpath: string): string | null => {
    try {
      return path.dirname(require.resolve(pkgJsonSubpath));
    } catch {
      return null;
    }
  };

  const lucideRoot = safePkgDir('lucide-static/package.json');
  const tablerRoot = safePkgDir('@tabler/icons/package.json');
  const materialRoot = safePkgDir('@material-design-icons/svg/package.json');

  return {
    lucide: lucideRoot ? path.join(lucideRoot, 'icons') : null,
    'tabler-outline': tablerRoot ? path.join(tablerRoot, 'icons', 'outline') : null,
    'tabler-filled': tablerRoot ? path.join(tablerRoot, 'icons', 'filled') : null,
    'material-filled': materialRoot ? path.join(materialRoot, 'filled') : null,
    'material-outlined': materialRoot ? path.join(materialRoot, 'outlined') : null,
  };
}

/**
 * Ensures standalone SVG markup renders dark crisp ink on transparent/light surfaces
 * and includes xmlns so @resvg/resvg-js never rejects inline browser SVGs.
 */
export function normalizeSvgMarkupForRaster(rawSvg: string): string {
  let svg = String(rawSvg || '').trim();
  if (!svg || !svg.toLowerCase().includes('<svg')) return '';

  // Ensure XML namespace on root <svg ...>
  if (!/xmlns\s*=/i.test(svg)) {
    svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }

  // Replace currentColor with dark ink (#111111)
  svg = svg.replace(/currentColor/gi, '#111111');

  // Detect whether the SVG already has visible non-white stroke/fill foreground colors.
  // If so, white fills (e.g. <rect fill="white" rx="15.5" stroke="#3366CC"> button discs)
  // are background surfaces and must become transparent rather than solid black circles.
  const isWhiteColor = (val: string) =>
    /^(?:#fff(?:fff)?|white|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))$/i.test(val.trim());
  const isNoneOrTransparent = (val: string) => /^(?:none|transparent)$/i.test(val.trim());
  let hasNonWhiteInk = false;
  const paintMatches = svg.matchAll(/(?:fill|stroke)\s*(?:=\s*["']([^"']+)["']|:\s*([^;"'}]+))/gi);
  for (const m of paintMatches) {
    const color = (m[1] || m[2] || '').trim();
    if (!color || isNoneOrTransparent(color) || isWhiteColor(color)) continue;
    hasNonWhiteInk = true;
    break;
  }

  if (hasNonWhiteInk) {
    svg = svg
      .replace(/(fill\s*=\s*["'])(?:#fff(?:fff)?|white|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))(["'])/gi, '$1none$2')
      .replace(/(fill\s*:\s*)(?:#fff(?:fff)?|white|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))/gi, '$1none');

    // Strip decorative full-viewBox button-frame <rect> (e.g. pill/circle border around a + / - icon)
    // when the SVG contains other visible geometry inside it.
    const vbMatch = svg.match(/viewBox\s*=\s*["']\s*([-\d.]+)\s+([-\d.]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i);
    if (vbMatch) {
      const vbW = parseFloat(vbMatch[3]);
      const vbH = parseFloat(vbMatch[4]);
      if (vbW > 0 && vbH > 0 && /<(?:path|line|polyline|polygon|circle|ellipse)\b/i.test(svg)) {
        svg = svg.replace(/<rect\b([^>]*)(?:\/>|><\/rect>)/gi, (full, attrs: string) => {
          const wM = attrs.match(/(?:^|\s)width\s*=\s*["']([\d.]+)["']/i);
          const hM = attrs.match(/(?:^|\s)height\s*=\s*["']([\d.]+)["']/i);
          if (!wM || !hM) return full;
          const rw = parseFloat(wM[1]);
          const rh = parseFloat(hM[1]);
          const fillM = attrs.match(/(?:^|\s)fill\s*=\s*["']([^"']+)["']/i);
          const hasNoFill = !fillM || isNoneOrTransparent(fillM[1]);
          if (hasNoFill && rw >= vbW * 0.9 && rh >= vbH * 0.9) {
            return '';
          }
          return full;
        });
      }
    }
  } else {
    // Monochrome white-on-dark icon: recolor white ink to dark so it renders visibly on light canvas
    svg = svg
      .replace(/((?:fill|stroke)\s*=\s*["'])(?:#fff(?:fff)?|white|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))(["'])/gi, '$1#111111$2')
      .replace(/((?:fill|stroke)\s*:\s*)(?:#fff(?:fff)?|white|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))/gi, '$1#111111');
  }

  return svg;
}

let cachedCatalogSamples: LoadedIconSample[] | null = null;

export function loadIconCatalogSamples(): LoadedIconSample[] {
  if (cachedCatalogSamples) return cachedCatalogSamples;

  const packDirs = resolvePackDirs();
  const samples: LoadedIconSample[] = [];
  const seenKeys = new Set<string>();

  for (const concept of ICON_CONCEPTS) {
    for (const src of concept.sources) {
      const dir = packDirs[src.pack];
      if (!dir) continue;
      const filePath = path.join(dir, `${src.name}.svg`);
      if (!fs.existsSync(filePath)) continue;
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const svg = normalizeSvgMarkupForRaster(raw);
        if (!svg) continue;
        const key = `${concept.label}::${src.pack}::${src.name}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        samples.push({
          label: concept.label,
          key,
          pack: src.pack,
          directional: Boolean(concept.directional),
          isDropdownTrigger: Boolean(concept.isDropdownTrigger),
          expandedHint: concept.expandedHint,
          svg,
        });
      } catch {}
    }
  }

  cachedCatalogSamples = samples;
  return samples;
}
