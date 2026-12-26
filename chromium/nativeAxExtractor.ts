import type { Page } from 'patchright';
import type { ChromiumRuntime } from './types.ts';
import { isNoisyAdFrameUrl } from './runtimeUtils.ts';

const AX_IGNORED_SUBTREE_REASONS = new Set([
  'notRendered',
  'ariaHiddenSubtree',
  'ariaHiddenElement',
  'inertSubtree',
  'hiddenElement',
  'notVisible',
]);

const AX_MODAL_ROLES = new Set(['dialog', 'alertdialog', 'menu', 'listbox']);

function getAxNodeProp(node: any, name: string): any {
  if (!Array.isArray(node?.properties)) return undefined;
  const p = node.properties.find((prop: any) => prop?.name === name);
  return p?.value?.value;
}

function isAxNodeHiddenOrIgnored(node: any): boolean {
  if (getAxNodeProp(node, 'hidden') === true) return true;
  if (!node?.ignored) return false;
  if (Array.isArray(node?.ignoredReasons)) {
    return node.ignoredReasons.some((r: any) => AX_IGNORED_SUBTREE_REASONS.has(r?.name));
  }
  return false;
}

export function findPriorityOverlayRootIds(nodes: any[]): string[] {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const nodeById = new Map<string, any>();
  const parentById = new Map<string, string>();
  for (const n of nodes) {
    if (!n?.nodeId) continue;
    nodeById.set(n.nodeId, n);
    if (Array.isArray(n.childIds)) {
      for (const cid of n.childIds) {
        if (cid && !parentById.has(cid)) parentById.set(cid, n.nodeId);
      }
    }
  }

  const isOverlayCandidate = (node: any): boolean => {
    const roleLower = String(node?.role?.value || '').trim().toLowerCase();
    return AX_MODAL_ROLES.has(roleLower) || getAxNodeProp(node, 'modal') === true;
  };

  const hasVisibleDescendantContent = (nodeId: string, maxDepth: number = 6, seen = new Set<string>()): boolean => {
    if (maxDepth <= 0 || seen.has(nodeId)) return false;
    seen.add(nodeId);
    const n = nodeById.get(nodeId);
    if (!n || !Array.isArray(n.childIds)) return false;
    for (const cid of n.childIds) {
      const child = nodeById.get(cid);
      if (!child || isAxNodeHiddenOrIgnored(child)) continue;
      const r = String(child?.role?.value || '').trim().toLowerCase();
      const name = String(child?.name?.value || '').trim();
      if (!child.ignored && r !== 'inlinetextbox' && r !== 'linebreak' && (name.length > 0 || r !== 'generic')) {
        return true;
      }
      if (hasVisibleDescendantContent(cid, maxDepth - 1, seen)) return true;
    }
    return false;
  };

  const overlayRoots: string[] = [];
  for (const n of nodes) {
    if (!n?.nodeId || isAxNodeHiddenOrIgnored(n) || !isOverlayCandidate(n)) continue;
    let blockedByAncestor = false;
    let curId = parentById.get(n.nodeId);
    let hops = 0;
    while (curId && hops < 60) {
      hops++;
      const anc = nodeById.get(curId);
      if (!anc) break;
      if (isAxNodeHiddenOrIgnored(anc) || isOverlayCandidate(anc)) {
        blockedByAncestor = true;
        break;
      }
      curId = parentById.get(curId);
    }
    if (blockedByAncestor) continue;
    if (hasVisibleDescendantContent(n.nodeId)) {
      overlayRoots.push(n.nodeId);
    }
  }
  return overlayRoots;
}

export async function extractNativeAccessibilityTree(
  runtime: ChromiumRuntime,
  page: Page,
  options?: { signal?: AbortSignal }
): Promise<{
  accessibilityTree: string;
  elementCount: number;
  offscreenElements: {
    aboveCount: number;
    belowCount: number;
    aboveSamples: string[];
    belowSamples: string[];
  };
  hasCanvas: boolean;
  hasWorkspaceCanvas: boolean;
}> {
  const signal = options?.signal;
  const localAxTargetMap = new Map<string, any>();
  const localLinkMap = new Map<string, string>();

  let cdp: any;
  let mainAxRes: any;
  try {
    cdp = await runtime.getCDPSession(page);
    mainAxRes = await cdp.send('Accessibility.getFullAXTree');
  } catch {
    try {
      cdp = await runtime.getCDPSession(page, true);
      mainAxRes = await cdp.send('Accessibility.getFullAXTree');
    } catch (err: any) {
      console.error('[Chromium AX] Failed to retrieve native CDP accessibility tree:', err?.message || err);
      return {
        accessibilityTree: '',
        elementCount: 0,
        offscreenElements: { aboveCount: 0, belowCount: 0, aboveSamples: [], belowSamples: [] },
        hasCanvas: false,
        hasWorkspaceCanvas: false,
      };
    }
  }

  const childFrameTrees = new Map<string, any[]>();
  try {
    const frameTreeRes = await cdp.send('Page.getFrameTree');
    const collectChildFrameIds = (node: any): string[] => {
      const ids: string[] = [];
      if (Array.isArray(node?.childFrames)) {
        for (const cf of node.childFrames) {
          if (cf?.frame?.id) ids.push(cf.frame.id);
          ids.push(...collectChildFrameIds(cf));
        }
      }
      return ids;
    };
    const childFrameIds = collectChildFrameIds(frameTreeRes?.frameTree).slice(0, 8);
    await Promise.all(
      childFrameIds.map(async (frameId) => {
        try {
          const res = await cdp.send('Accessibility.getFullAXTree', { frameId });
          if (Array.isArray(res?.nodes) && res.nodes.length > 0) {
            childFrameTrees.set(frameId, res.nodes);
          }
        } catch {}
      })
    );
  } catch {}

  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'listbox',
    'option',
    'checkbox',
    'radio',
    'switch',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'treeitem',
    'slider',
    'spinbutton',
    'disclosuretriangle',
  ]);

  const MODAL_ROLES = AX_MODAL_ROLES;
  const LANDMARK_ROLES = new Set(['navigation', 'main', 'form', 'alert', 'status']);

  const PORTAL_OVERLAY_SELECTOR =
    '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"], [role="listbox"], ' +
    '[data-floating-ui-portal], [data-radix-popper-content-wrapper], [data-ds--portal], ' +
    '.atlaskit-portal, .atlaskit-portal-container, .notion-overlay-container, ' +
    '.MuiPopover-root, .MuiMenu-root, .ant-popover, .ant-dropdown, .tippy-box';

  const getProp = getAxNodeProp;

  const sanitizeText = (raw: any, maxLen: number): string => {
    if (raw === undefined || raw === null) return '';
    return String(raw)
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/"/g, "'")
      .trim()
      .slice(0, maxLen);
  };

  const isHiddenIgnored = isAxNodeHiddenOrIgnored;

  const lines: string[] = [];
  let interactiveCounter = 0;
  let totalChars = 0;
  const MAX_TEMP_INTERACTIVE = 340;
  const MAX_TEMP_AX_LINES = 600;
  const MAX_INTERACTIVE = 195;
  const MAX_LINES = 290;
  const MAX_CHARS = 15500;
  const usedChildFrames = new Set<string>();
  const skippedChildFrames = new Set<string>();
  const axCandidateMeta = new Map<
    string,
    {
      lineIndex: number;
      backendDOMNodeId: number;
      offX: number;
      offY: number;
      focused: boolean;
    }
  >();

  const pushLine = (line: string, isTempWalk = false): boolean => {
    if (isTempWalk) {
      if (lines.length >= MAX_TEMP_AX_LINES) return false;
      lines.push(line);
      totalChars += line.length + 1;
      return true;
    }
    if (lines.length >= MAX_LINES || totalChars + line.length + 1 > MAX_CHARS) {
      return false;
    }
    lines.push(line);
    totalChars += line.length + 1;
    return true;
  };

  const checkIframeVisibility = async (
    iframeBackendNodeId: number,
    parentOffX: number,
    parentOffY: number
  ): Promise<{ visible: boolean; offX: number; offY: number }> => {
    try {
      const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: iframeBackendNodeId });
      const objectId = resolved?.object?.objectId;
      if (!objectId) return { visible: false, offX: parentOffX, offY: parentOffY };
      const res = await cdp.send('Runtime.callFunctionOn', {
        objectId,
        arguments: [{ value: parentOffX }, { value: parentOffY }],
        functionDeclaration: `function(pOffX, pOffY) {
          const el = this.nodeType === 3 ? this.parentElement : this;
          if (!el || typeof el.getBoundingClientRect !== 'function') return { visible: false };
          const doc = el.ownerDocument || document;
          const win = doc.defaultView || window;
          if (el.closest && el.closest('[aria-hidden="true"], [inert]')) return { visible: false };
          let cur = el;
          while (cur && cur.nodeType === 1) {
            const cs = win.getComputedStyle(cur);
            if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) {
              return { visible: false };
            }
            cur = cur.parentElement;
          }
          const selfCs = win.getComputedStyle(el);
          if (selfCs.pointerEvents === 'none') return { visible: false };
          const r = el.getBoundingClientRect();
          if (r.width < 12 || r.height < 12) return { visible: false };
          const gx = r.left + pOffX;
          const gy = r.top + pOffY;
          if (gy + r.height <= 4 || gy >= 796 || gx + r.width <= 4 || gx >= 1276) return { visible: false };
          const docVw = win.innerWidth || 1280;
          const docVh = win.innerHeight || 800;
          const visL = Math.max(0, r.left);
          const visR = Math.min(docVw, r.right);
          const visT = Math.max(0, r.top);
          const visB = Math.min(docVh, r.bottom);
          if (visR - visL < 12 || visB - visT < 12) return { visible: false };
          const cx = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
          const cy = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
          const hit = doc.elementFromPoint(cx, cy);
          if (hit && hit !== el && !el.contains(hit)) {
            if (!hit.contains(el)) return { visible: false };
            const hr = hit.getBoundingClientRect();
            if (hr.width > r.width * 1.6 + 24 || hr.height > r.height * 1.6 + 24) return { visible: false };
          }
          return { visible: true, offX: Math.round(gx), offY: Math.round(gy) };
        }`,
        returnByValue: true,
      });
      const v = res?.result?.value;
      if (v?.visible) {
        return { visible: true, offX: Number(v.offX) || parentOffX, offY: Number(v.offY) || parentOffY };
      }
    } catch {}
    return { visible: false, offX: parentOffX, offY: parentOffY };
  };

  const topIframePrecheck = new Map<
    number,
    { frameId: string | null; vis: { visible: boolean; offX: number; offY: number } }
  >();
  if (Array.isArray(mainAxRes?.nodes) && childFrameTrees.size > 0) {
    const iframeBackendIds: number[] = [];
    for (const n of mainAxRes.nodes) {
      if (isHiddenIgnored(n)) continue;
      const rLower = String(n?.role?.value || '').trim().toLowerCase();
      if ((rLower === 'iframe' || rLower === 'iframepresentational') && n?.backendDOMNodeId) {
        iframeBackendIds.push(n.backendDOMNodeId);
      }
    }
    if (iframeBackendIds.length > 0) {
      await Promise.all(
        iframeBackendIds.slice(0, 16).map(async (bId) => {
          try {
            const desc = await cdp.send('DOM.describeNode', { backendNodeId: bId });
            const fId = desc?.node?.frameId || null;
            if (!fId || !childFrameTrees.has(fId)) {
              topIframePrecheck.set(bId, { frameId: null, vis: { visible: false, offX: 0, offY: 0 } });
              return;
            }
            const vis = await checkIframeVisibility(bId, 0, 0);
            topIframePrecheck.set(bId, { frameId: fId, vis });
          } catch {}
        })
      );
    }
  }

  const walkAxNodes = async (
    nodes: any[],
    depth: number,
    insideModal: boolean,
    suppressedText: string,
    frameOffX: number = 0,
    frameOffY: number = 0,
    prioritizeOverlays: boolean = false
  ): Promise<void> => {
    if (!Array.isArray(nodes) || nodes.length === 0) return;
    if (lines.length >= MAX_TEMP_AX_LINES) return;

    const nodeById = new Map<string, any>();
    for (const n of nodes) {
      if (n?.nodeId) nodeById.set(n.nodeId, n);
    }

    const root = nodes[0];
    const visited = new Set<string>();

    const hasInteractiveChild = (node: any, limitDepth = 3): boolean => {
      if (!node || limitDepth <= 0 || !Array.isArray(node.childIds)) return false;
      for (const cid of node.childIds) {
        const child = nodeById.get(cid);
        if (!child || isHiddenIgnored(child)) continue;
        const r = String(child?.role?.value || '').toLowerCase();
        if (INTERACTIVE_ROLES.has(r) || getProp(child, 'editable')) return true;
        if (hasInteractiveChild(child, limitDepth - 1)) return true;
      }
      return false;
    };

    const visit = async (
      nodeId: string,
      indentLevel: number,
      inModal: boolean,
      suppressed: string
    ): Promise<void> => {
      if (!nodeId || visited.has(nodeId)) return;
      if (lines.length >= MAX_TEMP_AX_LINES) return;
      visited.add(nodeId);

      const node = nodeById.get(nodeId);
      if (!node) return;
      if (isHiddenIgnored(node)) return;

      const rawRole = String(node?.role?.value || '').trim();
      const roleLower = rawRole.toLowerCase();

      // Always skip low-level InlineTextBox noise
      if (roleLower === 'inlinetextbox' || roleLower === 'linebreak') return;

      // Handle embedded iframes recursively via child frame AX trees ONLY if iframe is actually visible & unoccluded
      if ((roleLower === 'iframe' || roleLower === 'iframepresentational') && node.backendDOMNodeId) {
        let matchedFrameId: string | null = null;
        let iframeVis: { visible: boolean; offX: number; offY: number } | null = null;
        const cachedPre = frameOffX === 0 && frameOffY === 0 ? topIframePrecheck.get(node.backendDOMNodeId) : undefined;
        if (cachedPre) {
          matchedFrameId = cachedPre.frameId;
          iframeVis = cachedPre.vis;
        } else if (childFrameTrees.size > 0) {
          try {
            const desc = await cdp.send('DOM.describeNode', { backendNodeId: node.backendDOMNodeId });
            const fId = desc?.node?.frameId;
            if (fId && childFrameTrees.has(fId)) {
              matchedFrameId = fId;
            }
          } catch {}
          if (matchedFrameId && !usedChildFrames.has(matchedFrameId) && !skippedChildFrames.has(matchedFrameId)) {
            iframeVis = await checkIframeVisibility(node.backendDOMNodeId, frameOffX, frameOffY);
          }
        }
        if (matchedFrameId && !usedChildFrames.has(matchedFrameId) && !skippedChildFrames.has(matchedFrameId)) {
          const visResult = iframeVis || (await checkIframeVisibility(node.backendDOMNodeId, frameOffX, frameOffY));
          if (!visResult.visible) {
            skippedChildFrames.add(matchedFrameId);
            return;
          }
          usedChildFrames.add(matchedFrameId);
          const indent = '  '.repeat(Math.min(indentLevel, 4));
          const frameLabel = sanitizeText(node?.name?.value, 70);
          pushLine(`${indent}iframe${frameLabel ? ` "${frameLabel}"` : ''}`, true);
          await walkAxNodes(
            childFrameTrees.get(matchedFrameId)!,
            indentLevel + 1,
            inModal,
            suppressed,
            visResult.offX,
            visResult.offY
          );
          return;
        }
      }

      // Transparently unwrap ignored structural nodes (e.g. generic div wrappers)
      if (node.ignored) {
        if (Array.isArray(node.childIds)) {
          for (const cid of node.childIds) {
            await visit(cid, indentLevel, inModal, suppressed);
          }
        }
        return;
      }

      const editableProp = getProp(node, 'editable');
      const focusableProp = getProp(node, 'focusable') === true;
      const clickableProp = getProp(node, 'clickable') === true;
      const modalProp = getProp(node, 'modal') === true;
      const isModalContainer = inModal || MODAL_ROLES.has(roleLower) || modalProp;

      const safeName = sanitizeText(node?.name?.value, 100);
      const safeValue = sanitizeText(node?.value?.value, 90);
      const indent = '  '.repeat(Math.min(indentLevel, 4));

      // Normalize effective role cleanly for Brain LLM
      let effectiveRole = roleLower;
      if (editableProp && !INTERACTIVE_ROLES.has(roleLower)) {
        effectiveRole = 'textbox';
      } else if (roleLower === 'disclosuretriangle') {
        effectiveRole = 'button';
      } else if (clickableProp && !INTERACTIVE_ROLES.has(roleLower)) {
        effectiveRole = 'button';
      }

      const isAlwaysInputRole =
        effectiveRole === 'textbox' ||
        effectiveRole === 'searchbox' ||
        effectiveRole === 'combobox' ||
        effectiveRole === 'checkbox' ||
        effectiveRole === 'radio' ||
        effectiveRole === 'switch' ||
        effectiveRole === 'slider' ||
        effectiveRole === 'spinbutton';

      const isInteractiveCandidate =
        Boolean(node.backendDOMNodeId) &&
        interactiveCounter < MAX_TEMP_INTERACTIVE &&
        (INTERACTIVE_ROLES.has(effectiveRole) ||
          (effectiveRole === 'gridcell' && safeName.length > 0 && safeName.length <= 60 && !hasInteractiveChild(node, 2)) ||
          ((focusableProp || clickableProp) &&
            (effectiveRole === 'generic' || effectiveRole === 'cell' || effectiveRole === 'listitem' || effectiveRole === 'row' || effectiveRole === 'button') &&
            safeName.length > 0 &&
            safeName.length <= 80 &&
            !hasInteractiveChild(node, 2))) &&
        (safeName.length > 0 || safeValue.length > 0 || (isAlwaysInputRole && (effectiveRole !== 'combobox' || Boolean(editableProp) || focusableProp)));

      let nextIndent = indentLevel;
      let nextSuppressed = suppressed;

      if (isInteractiveCandidate) {
        const id = `el-${++interactiveCounter}`;
        const linkUrl = getProp(node, 'url');
        localAxTargetMap.set(id, {
          backendDOMNodeId: node.backendDOMNodeId,
          role: effectiveRole,
          name: safeName,
          value: safeValue || undefined,
          url: typeof linkUrl === 'string' ? linkUrl : undefined,
          frameOffX,
          frameOffY,
        });
        if (typeof linkUrl === 'string' && linkUrl.startsWith('http')) {
          localLinkMap.set(id, linkUrl);
        }

        const extras: string[] = [];
        const hasPopup = getProp(node, 'hasPopup') ?? getProp(node, 'haspopup');
        const expanded = getProp(node, 'expanded');
        const selected = getProp(node, 'selected');
        const checked = getProp(node, 'checked');
        const focused = getProp(node, 'focused');
        const disabled = getProp(node, 'disabled');

        if (hasPopup !== undefined && hasPopup !== false && String(hasPopup).toLowerCase() !== 'false') {
          const hp = String(hasPopup).trim().toLowerCase();
          if (hp) extras.push(hp === 'true' ? 'haspopup: true' : `haspopup: ${hp}`);
        }
        if (expanded === true) extras.push('expanded: true');
        else if (expanded === false) extras.push('expanded: false');
        if (selected === true) extras.push('selected: true');
        if (checked !== undefined && checked !== 'false' && checked !== false) extras.push(`checked: ${checked}`);
        if (disabled === true) extras.push('disabled: true');
        if (focused === true) extras.push('focused: true');

        let line = `${indent}- [${id}] ${effectiveRole} "${safeName}"`;
        if (effectiveRole === 'link' && typeof linkUrl === 'string' && linkUrl.startsWith('http')) {
          try {
            const host = new URL(linkUrl).hostname.replace(/^www\./, '');
            if (host) {
              line += ` (-> ${host})`;
            }
          } catch {}
        }
        if (safeValue && safeValue !== safeName) {
          line += ` (value: "${safeValue}")`;
        }
        if (extras.length > 0) {
          line += ` [${extras.join(', ')}]`;
        }

        if (pushLine(line, true)) {
          axCandidateMeta.set(id, {
            lineIndex: lines.length - 1,
            backendDOMNodeId: node.backendDOMNodeId,
            offX: frameOffX,
            offY: frameOffY,
            focused: focused === true,
          });
        }
        if (safeName) {
          nextSuppressed = safeName.toLowerCase();
        }
        // For listbox/combobox/menu, allow children to indent underneath; for leaf controls, suppress redundant child text
        if (MODAL_ROLES.has(effectiveRole) || effectiveRole === 'combobox') {
          nextIndent = indentLevel + 1;
        }
      } else if (MODAL_ROLES.has(roleLower) || modalProp) {
        pushLine(`${indent}${roleLower}${safeName ? ` "${safeName}"` : ''} [modal]`, true);
        nextIndent = indentLevel + 1;
      } else if (roleLower === 'heading' && safeName) {
        const level = getProp(node, 'level');
        if (!hasInteractiveChild(node, 2)) {
          pushLine(`${indent}heading${level ? ` [${level}]` : ''} "${safeName}"`, true);
          nextSuppressed = safeName.toLowerCase();
        } else {
          nextIndent = indentLevel;
        }
      } else if (LANDMARK_ROLES.has(roleLower) && (safeName || roleLower === 'alert' || roleLower === 'status')) {
        pushLine(`${indent}${roleLower}${safeName ? ` "${safeName}"` : ''}`, true);
        nextIndent = indentLevel + 1;
        if (safeName) nextSuppressed = safeName.toLowerCase();
      } else if (roleLower === 'statictext') {
        const cleanText = sanitizeText(node?.name?.value, 180);
        const norm = cleanText.toLowerCase();
        const isTrivialPunctuation = /^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(cleanText);
        const isDuplicate = Boolean(suppressed && (suppressed === norm || suppressed.includes(norm)));
        if (cleanText.length > 0 && !isTrivialPunctuation && !isDuplicate) {
          pushLine(`${indent}text "${cleanText}"`, true);
        }
        return;
      }

      if (Array.isArray(node.childIds)) {
        for (const cid of node.childIds) {
          await visit(cid, nextIndent, isModalContainer, nextSuppressed);
        }
      }
    };

    if (prioritizeOverlays) {
      const overlayRootIds = findPriorityOverlayRootIds(nodes);
      for (const oid of overlayRootIds) {
        if (lines.length >= MAX_TEMP_AX_LINES || interactiveCounter >= MAX_TEMP_INTERACTIVE) break;
        await visit(oid, depth, true, suppressedText);
      }
    }

    if (root?.nodeId) {
      await visit(root.nodeId, depth, insideModal, suppressedText);
    }
  };

  if (Array.isArray(mainAxRes?.nodes)) {
    await walkAxNodes(mainAxRes.nodes, 0, false, '', 0, 0, true);
  }

  // Exact per-node CDP visibility, active-modal & occlusion resolution (eliminates string-lookup poisoning)
  const keptNativePoints: Array<{ x: number; y: number }> = [];
  let offscreenAboveCount = 0;
  let offscreenBelowCount = 0;
  const offscreenAboveSamples: string[] = [];
  const offscreenBelowSamples: string[] = [];
  const seenOffscreenAbove = new Set<string>();
  const seenOffscreenBelow = new Set<string>();

  if (axCandidateMeta.size > 0) {
    const candidatesList = Array.from(axCandidateMeta.entries());
    const resolvedNodes: Array<{
      id: string;
      meta: { lineIndex: number; backendDOMNodeId: number; offX: number; offY: number; focused: boolean };
      objectId: string;
    }> = [];

    // Step 1: Resolve backendDOMNodeIds concurrently in wide batches (avoids 16 sequential barrier waits)
    const RESOLVE_BATCH = 120;
    for (let b = 0; b < candidatesList.length; b += RESOLVE_BATCH) {
      const batch = candidatesList.slice(b, b + RESOLVE_BATCH);
      const batchResolved = await Promise.all(
        batch.map(async ([id, meta]) => {
          try {
            const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: meta.backendDOMNodeId });
            const objectId = resolved?.object?.objectId;
            return objectId ? { id, meta, objectId: String(objectId) } : null;
          } catch {
            return null;
          }
        })
      );
      for (const item of batchResolved) {
        if (item) resolvedNodes.push(item);
      }
    }

    const applyCheckOutcome = (id: string, lineIndex: number, v: any) => {
      const entry = localAxTargetMap.get(id);
      if (v?.visible && typeof v.x === 'number' && typeof v.y === 'number') {
        if (entry) {
          entry.fallbackPoint = { x: v.x, y: v.y };
        }
        keptNativePoints.push({ x: v.x, y: v.y });
        if (lines[lineIndex] && !lines[lineIndex].includes(' @ (')) {
          lines[lineIndex] = `${lines[lineIndex]} @ (${v.x}, ${v.y})`;
        }
      } else if (v?.offscreen === 'above') {
        offscreenAboveCount++;
        const lbl = entry?.name ? `${entry.role} "${entry.name.slice(0, 36)}"` : '';
        if (lbl && !seenOffscreenAbove.has(lbl) && offscreenAboveSamples.length < 4) {
          seenOffscreenAbove.add(lbl);
          offscreenAboveSamples.push(lbl);
        }
      } else if (v?.offscreen === 'below') {
        offscreenBelowCount++;
        const lbl = entry?.name ? `${entry.role} "${entry.name.slice(0, 36)}"` : '';
        if (lbl && !seenOffscreenBelow.has(lbl) && offscreenBelowSamples.length < 6) {
          seenOffscreenBelow.add(lbl);
          offscreenBelowSamples.push(lbl);
        }
      }
    };

    const batchVisibilityFn = `function(offX, offY) {
      const nodes = [this];
      for (let a = 2; a < arguments.length; a++) nodes.push(arguments[a]);
      const vw = 1280;
      const vh = 800;
      const firstEl = nodes[0] && nodes[0].nodeType === 3 ? nodes[0].parentElement : nodes[0];
      const baseDoc = (firstEl && firstEl.ownerDocument) || document;
      const baseWin = baseDoc.defaultView || window;
      const baseDocVw = baseWin.innerWidth || vw;
      const baseDocVh = baseWin.innerHeight || vh;

      let sharedActiveModal = null;
      try {
        const modalEls = baseDoc.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
        for (let m = 0; m < modalEls.length; m++) {
          const mel = modalEls[m];
          if (mel.closest && mel.closest('[aria-hidden="true"], [inert]')) continue;
          const mcs = baseWin.getComputedStyle(mel);
          if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
          const mr = mel.getBoundingClientRect();
          if (mr.width >= 60 && mr.height >= 40 && mr.bottom > 0 && mr.top < baseDocVh && mr.right > 0 && mr.left < baseDocVw) {
            sharedActiveModal = mel;
          }
        }
      } catch {}

      const visCache = new WeakMap();
      const clipCache = new WeakMap();
      const ariaHiddenCache = new WeakMap();
      const isAriaHiddenOrInert = function(el) {
        let c = el;
        const chain = [];
        let hit = false;
        while (c && c.nodeType === 1) {
          const cached = ariaHiddenCache.get(c);
          if (cached !== undefined) {
            hit = cached;
            break;
          }
          chain.push(c);
          if ((c.getAttribute && c.getAttribute('aria-hidden') === 'true') || (c.hasAttribute && c.hasAttribute('inert'))) {
            hit = true;
            break;
          }
          c = c.parentElement;
        }
        for (let i = 0; i < chain.length; i++) ariaHiddenCache.set(chain[i], hit);
        return hit;
      };
      const out = new Array(nodes.length);

      for (let idx = 0; idx < nodes.length; idx++) {
        const rawNode = nodes[idx];
        const rawEl = rawNode && rawNode.nodeType === 3 ? rawNode.parentElement : rawNode;
        if (!rawEl || typeof rawEl.getBoundingClientRect !== 'function') {
          out[idx] = { visible: false };
          continue;
        }
        const doc = rawEl.ownerDocument || baseDoc;
        const win = doc === baseDoc ? baseWin : (doc.defaultView || baseWin);
        const docVw = win.innerWidth || vw;
        const docVh = win.innerHeight || vh;

        if (isAriaHiddenOrInert(rawEl)) {
          out[idx] = { visible: false };
          continue;
        }

        const r = rawEl.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) {
          out[idx] = { visible: false };
          continue;
        }

        const selfCs = win.getComputedStyle(rawEl);
        if (!selfCs || selfCs.display === 'none' || selfCs.visibility === 'hidden' || selfCs.pointerEvents === 'none') {
          out[idx] = { visible: false };
          continue;
        }

        const gx = r.left + offX;
        const gy = r.top + offY;
        if (gy + r.height <= 2) {
          out[idx] = { visible: false, offscreen: 'above' };
          continue;
        }
        if (gy >= vh - 2) {
          out[idx] = { visible: false, offscreen: 'below' };
          continue;
        }
        if (gx + r.width <= 2 || gx >= vw - 2) {
          out[idx] = { visible: false, offscreen: 'side' };
          continue;
        }

        let hiddenAnc = false;
        let cur = rawEl;
        while (cur && cur.nodeType === 1) {
          const cachedVis = cur !== rawEl ? visCache.get(cur) : undefined;
          if (cachedVis === false) {
            hiddenAnc = true;
            break;
          }
          if (cachedVis === true) break;
          const acs = cur === rawEl ? selfCs : win.getComputedStyle(cur);
          if (!acs || acs.display === 'none' || (Number(acs.opacity) <= 0 && !(cur === rawEl && rawEl.tagName === 'INPUT'))) {
            if (cur !== rawEl) visCache.set(cur, false);
            hiddenAnc = true;
            break;
          }
          if (cur !== rawEl) visCache.set(cur, true);
          cur = cur.parentElement;
        }
        if (hiddenAnc) {
          out[idx] = { visible: false };
          continue;
        }

        let activeModal = doc === baseDoc ? sharedActiveModal : null;
        if (doc !== baseDoc) {
          const modalEls = doc.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
          for (let m = 0; m < modalEls.length; m++) {
            const mel = modalEls[m];
            if (isAriaHiddenOrInert(mel)) continue;
            const mcs = win.getComputedStyle(mel);
            if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
            const mr = mel.getBoundingClientRect();
            if (mr.width >= 60 && mr.height >= 40 && mr.bottom > 0 && mr.top < docVh && mr.right > 0 && mr.left < docVw) {
              activeModal = mel;
            }
          }
        }
        if (activeModal && !activeModal.contains(rawEl)) {
          out[idx] = { visible: false, occludedByModal: true };
          continue;
        }

        let clipTop = 0;
        let clipBottom = docVh;
        let clipLeft = 0;
        let clipRight = docVw;
        if (selfCs.position !== 'fixed') {
          let clipAnc = rawEl.parentElement;
          while (clipAnc && clipAnc !== doc.documentElement && clipAnc !== doc.body) {
            let cBox = clipCache.get(clipAnc);
            if (cBox === undefined) {
              const acs = win.getComputedStyle(clipAnc);
              const ovY = (acs && acs.overflowY ? acs.overflowY : '').toLowerCase();
              const ovX = (acs && acs.overflowX ? acs.overflowX : '').toLowerCase();
              const clipsY = ovY === 'auto' || ovY === 'scroll' || ovY === 'overlay' || ovY === 'hidden' || ovY === 'clip';
              const clipsX = ovX === 'auto' || ovX === 'scroll' || ovX === 'overlay' || ovX === 'hidden' || ovX === 'clip';
              if (clipsY || clipsX) {
                const ar = clipAnc.getBoundingClientRect();
                cBox = ar.width > 0 && ar.height > 0 ? {
                  t: clipsY ? ar.top : -1e6,
                  b: clipsY ? ar.bottom : 1e6,
                  l: clipsX ? ar.left : -1e6,
                  r: clipsX ? ar.right : 1e6,
                } : null;
              } else {
                cBox = null;
              }
              clipCache.set(clipAnc, cBox);
            }
            if (cBox) {
              if (cBox.t > clipTop) clipTop = cBox.t;
              if (cBox.b < clipBottom) clipBottom = cBox.b;
              if (cBox.l > clipLeft) clipLeft = cBox.l;
              if (cBox.r < clipRight) clipRight = cBox.r;
            }
            clipAnc = clipAnc.parentElement;
          }
        }

        if (r.bottom <= clipTop + 2) {
          out[idx] = { visible: false, offscreen: 'above' };
          continue;
        }
        if (r.top >= clipBottom - 2) {
          out[idx] = { visible: false, offscreen: 'below' };
          continue;
        }
        if (r.right <= clipLeft + 2 || r.left >= clipRight - 2) {
          out[idx] = { visible: false, offscreen: 'side' };
          continue;
        }

        const visL = Math.max(0, clipLeft, r.left);
        const visR = Math.min(docVw, clipRight, r.right);
        const visT = Math.max(0, clipTop, r.top);
        const visB = Math.min(docVh, clipBottom, r.bottom);
        if (visR - visL < 4 || visB - visT < 4) {
          out[idx] = { visible: false, offscreen: 'side' };
          continue;
        }

        const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
        const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
        const visW = visR - visL;
        const sampleXs = [
          lcX,
          Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))),
          Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))),
        ];
        const rootNode = rawEl.getRootNode ? rawEl.getRootNode() : doc;
        const elArea = Math.max(1, r.width * r.height);
        let matchedPt = null;

        for (let s = 0; s < sampleXs.length; s++) {
          const sx = sampleXs[s];
          const sy = lcY;
          let hit = null;
          try {
            hit =
              (rootNode && typeof rootNode.elementFromPoint === 'function' ? rootNode.elementFromPoint(sx, sy) : null) ||
              doc.elementFromPoint(sx, sy);
          } catch {}
          if (!hit) continue;

          let ok = false;
          const hitLabel = hit.tagName === 'LABEL' ? hit : (hit.closest ? hit.closest('label') : null);
          if (hit === rawEl || rawEl.contains(hit)) {
            ok = true;
          } else if (hitLabel && (hitLabel.control === rawEl || (rawEl.id && hitLabel.getAttribute('for') === rawEl.id))) {
            ok = true;
          } else if (hit.contains(rawEl)) {
            const hr = hit.getBoundingClientRect();
            ok = hr.width * hr.height <= elArea * 2.5 && hr.width <= r.width * 1.8 + 24 && hr.height <= r.height * 1.8 + 24;
          } else if (rawEl.parentElement && rawEl.parentElement.contains(hit)) {
            const pr = rawEl.parentElement.getBoundingClientRect();
            ok = pr.width <= r.width * 1.8 + 24 && pr.height <= r.height * 1.8 + 24;
          }

          if (ok) {
            matchedPt = {
              visible: true,
              x: Math.max(1, Math.min(vw - 1, Math.round(sx + offX))),
              y: Math.max(1, Math.min(vh - 1, Math.round(sy + offY))),
            };
            break;
          }
        }

        out[idx] = matchedPt || { visible: false, occluded: true };
      }
      return out;
    }`;

    // Step 2: Group resolved elements by frame (offX, offY) so all objectIds in a batch share JS execution context
    const byFrameKey = new Map<string, typeof resolvedNodes>();
    for (const rn of resolvedNodes) {
      const fKey = `${rn.meta.offX}:${rn.meta.offY}`;
      const list = byFrameKey.get(fKey);
      if (list) list.push(rn);
      else byFrameKey.set(fKey, [rn]);
    }

    const CHECK_CHUNK = 45;
    const chunkPromises: Array<Promise<void>> = [];
    for (const frameNodes of byFrameKey.values()) {
      for (let c = 0; c < frameNodes.length; c += CHECK_CHUNK) {
        const chunk = frameNodes.slice(c, c + CHECK_CHUNK);
        chunkPromises.push(
          (async () => {
            try {
              const first = chunk[0];
              const args: any[] = [{ value: first.meta.offX }, { value: first.meta.offY }];
              for (let k = 1; k < chunk.length; k++) {
                args.push({ objectId: chunk[k].objectId });
              }
              const res = await cdp.send('Runtime.callFunctionOn', {
                objectId: first.objectId,
                arguments: args,
                functionDeclaration: batchVisibilityFn,
                returnByValue: true,
              });
              const vals = res?.result?.value;
              if (Array.isArray(vals) && vals.length === chunk.length) {
                for (let k = 0; k < chunk.length; k++) {
                  applyCheckOutcome(chunk[k].id, chunk[k].meta.lineIndex, vals[k]);
                }
                return;
              }
            } catch {}

            // Safe per-node fallback if any node in the chunk became stale or crossed context
            await Promise.all(
              chunk.map(async (item) => {
                try {
                  const res = await cdp.send('Runtime.callFunctionOn', {
                    objectId: item.objectId,
                    arguments: [{ value: item.meta.offX }, { value: item.meta.offY }],
                    functionDeclaration: batchVisibilityFn,
                    returnByValue: true,
                  });
                  const vals = res?.result?.value;
                  if (Array.isArray(vals) && vals[0]) {
                    applyCheckOutcome(item.id, item.meta.lineIndex, vals[0]);
                  }
                } catch {}
              })
            );
          })()
        );
      }
    }
    await Promise.all(chunkPromises);
  }

  // Strict Viewport-Only Interactive Pruning:
  // Drop off-screen, hidden, or occluded interactive [el-N] targets (no @ (x, y)), and trim off-screen text clutter
  const filteredLines: string[] = [];
  const keptNativeNames = new Set<string>();
  let keptTextCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^\s*-\s*\[(el-\d+)\]\s+[^\s"]+\s+"([^"]*)"(.*)$/);
    if (m) {
      const elId = m[1];
      const elLabel = m[2].trim().toLowerCase();
      const isVisibleInViewport = line.includes(' @ (');
      if (!isVisibleInViewport) {
        localAxTargetMap.delete(elId);
        localLinkMap.delete(elId);
        continue;
      }
      if (elLabel) keptNativeNames.add(elLabel);
      filteredLines.push(line);
    } else if (/^\s*text "/.test(line)) {
      if (keptTextCount < 35) {
        keptTextCount++;
        filteredLines.push(line);
      }
    } else {
      filteredLines.push(line);
    }
  }
  lines.length = 0;
  totalChars = 0;
  for (const fl of filteredLines) {
    if (!pushLine(fl)) break;
  }

  // Mid-way AXT Augmentation: scan visible, unoccluded DOM + Shadow DOM + visible child iframes
  // strictly for interactive widgets omitted from CDP AX (custom divs with cursor:pointer, floating portals, or <canvas>)
  let domClickables: Array<{
    role: string;
    label: string;
    x: number;
    y: number;
    area: number;
    priority: number;
    inOverlay?: boolean;
  }> = [];
  if (!signal?.aborted) {
    try {
    const allFrames = page.frames();
    const collectedDom: Array<{
      role: string;
      label: string;
      x: number;
      y: number;
      area: number;
      priority: number;
      inOverlay?: boolean;
    }> = [];

    const scanFrameDomClickables = async (frame: any, offsetX: number, offsetY: number) => {
      const evalPromise = frame
        .evaluate(
          ({ offX, offY, portalSel }: { offX: number; offY: number; portalSel: string }) => {
            const vw = 1280;
            const vh = 800;
            const docVw = window.innerWidth || vw;
            const docVh = window.innerHeight || vh;
            const results: Array<{
              role: string;
              label: string;
              x: number;
              y: number;
              area: number;
              priority: number;
              inOverlay?: boolean;
            }> = [];
            const seenCenters: Array<{ x: number; y: number; label: string; priority: number }> = [];

            const SKIP_DOM_TAGS: Record<string, number> = {
              html: 1,
              body: 1,
              head: 1,
              script: 1,
              style: 1,
              noscript: 1,
              template: 1,
              meta: 1,
              link: 1,
              br: 1,
              hr: 1,
              title: 1,
              desc: 1,
              option: 1,
              optgroup: 1,
              colgroup: 1,
              col: 1,
              svg: 1,
              path: 1,
              circle: 1,
              rect: 1,
              line: 1,
              polygon: 1,
              polyline: 1,
              ellipse: 1,
              use: 1,
              defs: 1,
              clippath: 1,
              lineargradient: 1,
              radialgradient: 1,
              stop: 1,
              mask: 1,
              symbol: 1,
              g: 1,
            };

            // Detect active visible modal inside frame so covered background DOM is skipped
            let activeModal: Element | null = null;
            const modalEls = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
            for (let m = 0; m < modalEls.length; m++) {
              const mel = modalEls[m] as HTMLElement;
              if (mel.closest('[aria-hidden="true"], [inert]')) continue;
              const mcs = window.getComputedStyle(mel);
              if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
              const mr = mel.getBoundingClientRect();
              if (mr.width >= 60 && mr.height >= 40 && mr.bottom > 0 && mr.top < docVh && mr.right > 0 && mr.left < docVw) {
                activeModal = mel;
              }
            }

            const roots: Array<Document | ShadowRoot> = [];
            if (document.body) roots.push(document);
            const ancVisibleCache = new WeakMap<Element, boolean>();
            const ancAriaHiddenCache = new WeakMap<Element, boolean>();
            const domFn: any = {};
            domFn.isHiddenAttrAnc = (elem: Element): boolean => {
              let c: Element | null = elem;
              const chain: Element[] = [];
              let hit = false;
              while (c && c.nodeType === 1) {
                const cached = ancAriaHiddenCache.get(c);
                if (cached !== undefined) {
                  hit = cached;
                  break;
                }
                chain.push(c);
                if (c.getAttribute('aria-hidden') === 'true' || c.hasAttribute('inert')) {
                  hit = true;
                  break;
                }
                c = c.parentElement;
              }
              for (let ci = 0; ci < chain.length; ci++) ancAriaHiddenCache.set(chain[ci], hit);
              return hit;
            };

            for (let rIdx = 0; rIdx < roots.length; rIdx++) {
              const root = roots[rIdx];
              const all = root.querySelectorAll('*');
              for (let eIdx = 0; eIdx < all.length; eIdx++) {
                const el = all[eIdx] as HTMLElement;
                if (el.shadowRoot) {
                  roots.push(el.shadowRoot);
                }
                const tag = el.tagName ? el.tagName.toLowerCase() : '';
                if (SKIP_DOM_TAGS[tag]) {
                  continue;
                }

                const rect = el.getBoundingClientRect();
                if (rect.width < 8 || rect.height < 8) continue;
                const gx = rect.left + offX;
                const gy = rect.top + offY;
                if (gy + rect.height <= 0 || gy >= vh || gx + rect.width <= 0 || gx >= vw) continue;

                const roleAttr = (el.getAttribute('role') || '').toLowerCase();
                const inputType = tag === 'input' ? String((el as HTMLInputElement).type || '').toLowerCase() : '';
                const isSubmitBtn = tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset');
                const ceAttr = (el.getAttribute('contenteditable') || '').toLowerCase();
                const isEditableEl =
                  tag === 'input' ||
                  tag === 'textarea' ||
                  tag === 'select' ||
                  el.isContentEditable ||
                  ceAttr === 'true' ||
                  ceAttr === 'plaintext-only' ||
                  roleAttr === 'textbox' ||
                  roleAttr === 'searchbox' ||
                  roleAttr === 'combobox';

                const isCanvas = tag === 'canvas';
                const isHugeWrapper = !isCanvas && !isEditableEl && rect.width > vw * 0.85 && rect.height > vh * 0.7;
                if (isHugeWrapper) continue;

                if (domFn.isHiddenAttrAnc(el)) continue;
                if (activeModal && !activeModal.contains(el)) {
                  if (!el.closest(portalSel)) {
                    continue;
                  }
                }

                const cs = window.getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0 || cs.pointerEvents === 'none') {
                  ancVisibleCache.set(el, false);
                  continue;
                }

                const cls = typeof el.className === 'string' ? el.className : '';
                const hasBtnClass =
                  /(?:^|\s|[-_])(?:button|btn|cta|apply|submit)(?:\s|$|[-_])/i.test(cls) &&
                  !el.querySelector('button, a, [role="button"]');
                const isCustomBtn = tag.includes('button') || tag.endsWith('-btn');
                const hasClickAttr =
                  el.hasAttribute('onclick') ||
                  roleAttr === 'button' ||
                  roleAttr === 'tab' ||
                  roleAttr === 'menuitem' ||
                  roleAttr === 'menuitemcheckbox' ||
                  roleAttr === 'menuitemradio' ||
                  roleAttr === 'option' ||
                  roleAttr === 'treeitem';
                const hasPointer = cs.cursor === 'pointer';
                const isEditableInput = isEditableEl && !isSubmitBtn;
                const isButtonLike = tag === 'button' || roleAttr === 'button' || isSubmitBtn || isCustomBtn || hasClickAttr || hasBtnClass;
                const isLinkLike = tag === 'a' || roleAttr === 'link';

                if (!(isCanvas || isEditableInput || isButtonLike || isLinkLike || hasPointer)) {
                  continue;
                }

                let zeroAnc = false;
                let anc = el.parentElement;
                while (anc) {
                  const cachedAnc = ancVisibleCache.get(anc);
                  if (cachedAnc === false) {
                    zeroAnc = true;
                    break;
                  }
                  if (cachedAnc === true) break;
                  const acs = window.getComputedStyle(anc);
                  if (!acs || acs.display === 'none' || Number(acs.opacity) <= 0) {
                    ancVisibleCache.set(anc, false);
                    zeroAnc = true;
                    break;
                  }
                  ancVisibleCache.set(anc, true);
                  anc = anc.parentElement;
                }
                if (zeroAnc) continue;

                let labelledByText = '';
                const labelledByIds = (el.getAttribute('aria-labelledby') || '').trim();
                if (labelledByIds) {
                  const parts: string[] = [];
                  for (const lid of labelledByIds.split(/\s+/)) {
                    const lEl = document.getElementById(lid);
                    if (lEl) {
                      const t = (lEl.innerText || lEl.textContent || '').trim();
                      if (t) parts.push(t);
                    }
                  }
                  labelledByText = parts.join(' ').trim();
                }

                const aria =
                  el.getAttribute('aria-label') ||
                  labelledByText ||
                  el.getAttribute('title') ||
                  el.getAttribute('placeholder') ||
                  '';
                const valLabel = isSubmitBtn ? String((el as HTMLInputElement).value || '') : '';
                const isNativeField = tag === 'input' || tag === 'textarea' || tag === 'select';
                const inner = isCanvas
                  ? el.id || 'Drawing Canvas'
                  : isEditableInput
                    ? el.getAttribute('name') || (isNativeField ? inputType || `${tag} field` : el.innerText || el.textContent || '')
                    : valLabel || el.innerText || el.textContent || '';
                const rawLabel = aria || inner || (isCanvas ? 'Drawing Canvas' : '');
                const label = String(rawLabel)
                  .replace(/[\r\n\t]+/g, ' ')
                  .replace(/\s+/g, ' ')
                  .replace(/"/g, "'")
                  .trim()
                  .slice(0, 80);

                const normLabelLower = label.toLowerCase();
                if (
                  label.length > 0 &&
                  label.length <= 80 &&
                  normLabelLower !== 'div' &&
                  normLabelLower !== 'span' &&
                  normLabelLower !== 'section'
                ) {
                  // Local occlusion check via elementFromPoint
                  const visL = Math.max(0, rect.left);
                  const visR = Math.min(docVw, rect.right);
                  const visT = Math.max(0, rect.top);
                  const visB = Math.min(docVh, rect.bottom);
                  if (visR - visL < 4 || visB - visT < 4) continue;
                  const lx = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                  const ly = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                  const topHit =
                    (root instanceof ShadowRoot ? root.elementFromPoint(lx, ly) : null) || document.elementFromPoint(lx, ly);

                  let isUnoccluded = false;
                  if (topHit) {
                    if (topHit === el || el.contains(topHit)) {
                      isUnoccluded = true;
                    } else if (topHit.contains(el)) {
                      const thr = topHit.getBoundingClientRect();
                      isUnoccluded =
                        thr.width * thr.height <= rect.width * rect.height * 2.5 &&
                        thr.width <= rect.width * 1.8 + 24 &&
                        thr.height <= rect.height * 1.8 + 24;
                    } else if (el.parentElement && el.parentElement.contains(topHit)) {
                      const pr = el.parentElement.getBoundingClientRect();
                      isUnoccluded = pr.width <= rect.width * 1.8 + 24 && pr.height <= rect.height * 1.8 + 24;
                    }
                  }
                  if (!isUnoccluded) continue;

                  const inOverlay = Boolean(el.closest(portalSel));
                  const cx = Math.max(1, Math.min(vw - 1, Math.round(lx + offX)));
                  const cy = Math.max(1, Math.min(vh - 1, Math.round(ly + offY)));
                  const role = isCanvas
                    ? 'canvas'
                    : isEditableInput
                      ? roleAttr || (tag === 'select' ? 'combobox' : 'textbox')
                      : roleAttr === 'menuitem' ||
                          roleAttr === 'menuitemcheckbox' ||
                          roleAttr === 'menuitemradio' ||
                          roleAttr === 'option'
                        ? roleAttr === 'option'
                          ? 'option'
                          : 'menuitem'
                        : isLinkLike && !isButtonLike
                          ? 'link'
                          : 'button';
                  const priority = inOverlay
                    ? 4
                    : isEditableInput || isButtonLike
                      ? 3
                      : isLinkLike
                        ? 2
                        : isCanvas
                          ? 0
                          : 1;

                  let existingIdx = -1;
                  for (let sIdx = 0; sIdx < seenCenters.length; sIdx++) {
                    if (Math.abs(seenCenters[sIdx].x - cx) <= 14 && Math.abs(seenCenters[sIdx].y - cy) <= 14) {
                      existingIdx = sIdx;
                      break;
                    }
                  }
                  if (existingIdx === -1) {
                    seenCenters.push({ x: cx, y: cy, label: normLabelLower, priority });
                    results.push({
                      role,
                      label,
                      x: cx,
                      y: cy,
                      area: Math.round(rect.width * rect.height),
                      priority,
                      inOverlay,
                    });
                  } else if (
                    priority > seenCenters[existingIdx].priority ||
                    (priority === seenCenters[existingIdx].priority && label.length <= seenCenters[existingIdx].label.length)
                  ) {
                    seenCenters[existingIdx] = { x: cx, y: cy, label: normLabelLower, priority };
                    results[existingIdx] = {
                      role,
                      label,
                      x: cx,
                      y: cy,
                      area: Math.round(rect.width * rect.height),
                      priority,
                      inOverlay,
                    };
                  }
                }
              }
            }

            return { domClickables: results };
          },
          { offX: offsetX, offY: offsetY, portalSel: PORTAL_OVERLAY_SELECTOR }
        )
        .catch(() => null);

      if (offsetX === 0 && offsetY === 0 && frame === page.mainFrame()) {
        return evalPromise;
      }
      return Promise.race([
        evalPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 350)),
      ]);
    };

    const mainFrameRes = await scanFrameDomClickables(page.mainFrame(), 0, 0);
    if (mainFrameRes && Array.isArray(mainFrameRes.domClickables)) {
      collectedDom.push(...mainFrameRes.domClickables);
    }

    const childFrames = allFrames.filter(
      (f) => f !== page.mainFrame() && !f.isDetached() && !isNoisyAdFrameUrl(f.url())
    );
    if (childFrames.length > 0 && collectedDom.length < 120) {
      const childDomArrays = await Promise.all(
        childFrames.slice(0, 12).map(async (frame) => {
          try {
            const frameEl = await frame.frameElement();
            const meta = await frameEl
              .evaluate((el) => {
                const elem = el as HTMLElement;
                if (!elem || elem.closest('[aria-hidden="true"], [inert]')) return null;
                let cur: HTMLElement | null = elem;
                while (cur) {
                  const cs = window.getComputedStyle(cur);
                  if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) return null;
                  cur = cur.parentElement;
                }
                const selfCs = window.getComputedStyle(elem);
                if (selfCs.pointerEvents === 'none') return null;
                const r = elem.getBoundingClientRect();
                if (r.width < 12 || r.height < 12) return null;
                const vw = window.innerWidth || 1280;
                const vh = window.innerHeight || 800;
                if (r.bottom <= 4 || r.top >= vh - 4 || r.right <= 4 || r.left >= vw - 4) return null;
                const cx = Math.max(1, Math.min(vw - 1, Math.round((Math.max(0, r.left) + Math.min(vw, r.right)) / 2)));
                const cy = Math.max(1, Math.min(vh - 1, Math.round((Math.max(0, r.top) + Math.min(vh, r.bottom)) / 2)));
                const hit = document.elementFromPoint(cx, cy);
                if (hit && hit !== elem && !elem.contains(hit)) {
                  if (!hit.contains(elem)) return null;
                  const hr = hit.getBoundingClientRect();
                  if (hr.width > r.width * 1.6 + 24 || hr.height > r.height * 1.6 + 24) return null;
                }
                return { x: r.left, y: r.top };
              })
              .catch(() => null);
            if (!meta) return [];
            const res = await scanFrameDomClickables(frame, meta.x, meta.y);
            return res && Array.isArray(res.domClickables) ? res.domClickables : [];
          } catch {
            return [];
          }
        })
      );
      for (const arr of childDomArrays) {
        if (collectedDom.length >= 120) break;
        collectedDom.push(...arr);
      }
    }

    collectedDom.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.area - b.area;
    });
    domClickables = collectedDom.slice(0, 110);
    } catch (domErr: any) {
      console.warn('[Chromium AX] DOM clickability scan warning:', domErr?.message || domErr);
    }
  }

  if (domClickables.length > 0) {
    const matchedDomIndices = new Set<number>();

    // Pass A: Upgrade matching `text "..."` lines in-place into clickable `- [el-N] button "..." @ (x, y)`
    for (let i = 0; i < lines.length; i++) {
      if (interactiveCounter >= MAX_TEMP_INTERACTIVE) break;
      const m = lines[i].match(/^(\s*)text "(.+)"$/);
      if (!m) continue;
      const indent = m[1];
      const textVal = m[2];
      const normText = textVal.trim().toLowerCase().replace(/[*•]+$/g, '').trim();
      if (!normText || keptNativeNames.has(normText)) continue;

      const domIdx = domClickables.findIndex((d, idx) => {
        if (matchedDomIndices.has(idx) || d.role === 'canvas') return false;
        const normDom = d.label.toLowerCase().replace(/[*•]+$/g, '').trim();
        return normDom === normText;
      });
      if (domIdx !== -1) {
        matchedDomIndices.add(domIdx);
        const item = domClickables[domIdx];
        const id = `el-${++interactiveCounter}`;
        localAxTargetMap.set(id, {
          role: item.role,
          name: item.label,
          fallbackPoint: { x: item.x, y: item.y },
        });
        keptNativeNames.add(normText);
        keptNativeNames.add(item.label.toLowerCase());
        keptNativePoints.push({ x: item.x, y: item.y });
        lines[i] = `${indent}- [${id}] ${item.role} "${item.label}" @ (${item.x}, ${item.y})`;
      }
    }

    // Pass B: Promote open floating portal/overlay controls FIRST (never truncated), then append regular extras
    const extrasToAdd = domClickables.filter((item, idx) => {
      if (matchedDomIndices.has(idx)) return false;
      const norm = item.label.toLowerCase();
      if (item.role !== 'canvas') {
        if (keptNativeNames.has(norm)) return false;
        const nearExistingNative = keptNativePoints.some(
          (pt) => Math.abs(pt.x - item.x) <= 14 && Math.abs(pt.y - item.y) <= 14
        );
        if (nearExistingNative) return false;
      }
      return true;
    });

    const overlayExtras = extrasToAdd.filter((item) => item.inOverlay);
    const regularExtras = extrasToAdd.filter((item) => !item.inOverlay);

    if (overlayExtras.length > 0) {
      const overlayLinesToPrepend: string[] = ['open_overlay_controls'];
      for (const item of overlayExtras.slice(0, 40)) {
        const id = `el-${++interactiveCounter}`;
        localAxTargetMap.set(id, {
          role: item.role,
          name: item.label,
          fallbackPoint: { x: item.x, y: item.y },
        });
        keptNativeNames.add(item.label.toLowerCase());
        keptNativePoints.push({ x: item.x, y: item.y });
        overlayLinesToPrepend.push(`  - [${id}] ${item.role} "${item.label}" @ (${item.x}, ${item.y})`);
      }
      const combined = [...overlayLinesToPrepend, ...lines];
      lines.length = 0;
      totalChars = 0;
      for (const cl of combined) {
        if (!pushLine(cl)) break;
      }
    }

    if (regularExtras.length > 0 && lines.length < MAX_LINES) {
      let addedHeader = false;
      for (const item of regularExtras.slice(0, 50)) {
        if (lines.length >= MAX_LINES || totalChars >= MAX_CHARS) break;
        if (!addedHeader) {
          pushLine('visual_interactive_elements');
          addedHeader = true;
        }
        const id = `el-${++interactiveCounter}`;
        localAxTargetMap.set(id, {
          role: item.role,
          name: item.label,
          fallbackPoint: { x: item.x, y: item.y },
        });
        keptNativeNames.add(item.label.toLowerCase());
        keptNativePoints.push({ x: item.x, y: item.y });
        pushLine(`  - [${id}] ${item.role} "${item.label}" @ (${item.x}, ${item.y})`);
      }
    }
  }

  // Renumber all kept viewport-visible [el-N] targets sequentially (el-1, el-2, ...) and commit atomically unless aborted
  let finalCounter = 0;
  const finalTargetMap = new Map<string, any>();
  const finalLinkMap = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*-\s*)\[(el-\d+)\](\s+.*)$/);
    if (!m) continue;
    const oldId = m[2];
    const newId = `el-${++finalCounter}`;
    lines[i] = `${m[1]}[${newId}]${m[3]}`;
    const entry = localAxTargetMap.get(oldId);
    if (entry) finalTargetMap.set(newId, entry);
    const href = localLinkMap.get(oldId);
    if (href) finalLinkMap.set(newId, href);
    if (finalCounter >= MAX_INTERACTIVE) {
      lines.length = i + 1;
      break;
    }
  }
  if (!signal?.aborted) {
    runtime.axTargetMap.clear();
    runtime.linkMap.clear();
    for (const [k, v] of finalTargetMap.entries()) runtime.axTargetMap.set(k, v);
    for (const [k, v] of finalLinkMap.entries()) runtime.linkMap.set(k, v);
  }
  interactiveCounter = finalCounter;
  const hasCanvas = domClickables.some((d) => d.role === 'canvas' && d.area >= 1600);
  const hasWorkspaceCanvas = domClickables.some((d) => d.role === 'canvas' && d.area >= 90000);

  return {
    accessibilityTree: lines.join('\n'),
    elementCount: interactiveCounter,
    offscreenElements: {
      aboveCount: offscreenAboveCount,
      belowCount: offscreenBelowCount,
      aboveSamples: offscreenAboveSamples,
      belowSamples: offscreenBelowSamples,
    },
    hasCanvas,
    hasWorkspaceCanvas,
  };
}
