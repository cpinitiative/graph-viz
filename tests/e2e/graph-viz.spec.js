import { expect, test } from '@playwright/test';
import JSZip from 'jszip';
import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'url';
import { GRAPH_PRESETS } from '../../src/components/visualizers/Graphs/graphStudio/data/graphPresets.js';
import { compareCameraPixels } from './helpers/mp4Camera.js';

const unexpectedConsoleTypes = new Set(['error']);

const watchForUnexpectedErrors = page => {
  const errors = [];

  page.on('console', message => {
    if (unexpectedConsoleTypes.has(message.type())) {
      const sourceUrl = message.location().url;
      errors.push(
        `console.${message.type()}: ${message.text()}${sourceUrl ? ` (${sourceUrl})` : ''}`
      );
    }
  });

  page.on('pageerror', error => {
    errors.push(`pageerror: ${error.message}`);
  });

  return errors;
};

const graphCanvas = page =>
  page
    .getByTestId('graph-canvas-svg')
    .or(page.locator('svg#graph-studio-canvas-svg'));

const nodeCircleSelector =
  'g[data-export-content="true"] circle[data-node-outline-id]';

const graphNodeCircles = page => graphCanvas(page).locator(nodeCircleSelector);

const propertyPanel = page => page.getByTestId('property-panel');
const leftSidebar = page => page.getByTestId('left-sidebar');

const getCanvasViewSnapshot = async page => ({
  x: await graphCanvas(page).getAttribute('data-view-x'),
  y: await graphCanvas(page).getAttribute('data-view-y'),
  zoom: await graphCanvas(page).getAttribute('data-view-zoom'),
});

const getRenderedContentViewportBounds = async page =>
  graphCanvas(page).evaluate(svg => {
    const content = svg.querySelector('[data-export-content="true"]');
    const viewport = svg.getBoundingClientRect();
    const renderedRects = Array.from(
      content?.querySelectorAll('circle, path, polygon, text') ?? []
    )
      .filter(
        element =>
          !element.matches(
            '[data-edge-hit-target-id], [data-editor-decoration]'
          )
      )
      .map(element => element.getBoundingClientRect())
      .filter(
        bounds =>
          [bounds.left, bounds.top, bounds.right, bounds.bottom].every(
            Number.isFinite
          ) &&
          (bounds.width > 0 || bounds.height > 0)
      );
    if (!renderedRects.length) return null;
    return {
      left:
        Math.min(...renderedRects.map(bounds => bounds.left)) - viewport.left,
      top: Math.min(...renderedRects.map(bounds => bounds.top)) - viewport.top,
      right:
        Math.max(...renderedRects.map(bounds => bounds.right)) - viewport.left,
      bottom:
        Math.max(...renderedRects.map(bounds => bounds.bottom)) - viewport.top,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
    };
  });

const getNodePositionSnapshot = async page =>
  graphCanvas(page).evaluate((svg, selector) => {
    return Array.from(svg.querySelectorAll(selector)).map(circle => ({
      id: circle.closest('g')?.textContent?.trim() ?? '',
      x: Number(circle.getAttribute('cx')),
      y: Number(circle.getAttribute('cy')),
    }));
  }, nodeCircleSelector);

const expectTooltipInsideViewport = async tooltip => {
  await expect(tooltip).toBeVisible();
  expect(
    await tooltip.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      return (
        bounds.left >= 0 &&
        bounds.top >= 0 &&
        bounds.right <= window.innerWidth &&
        bounds.bottom <= window.innerHeight
      );
    })
  ).toBe(true);
};

const choosePreset = async (page, value) => {
  await page.getByLabel('Load graph preset').selectOption(value);
  await expect(graphCanvas(page)).toBeVisible();
};

const getRequiredBox = async locator => {
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  return box;
};

const expectSelectedTimelineFrameCardVisual = async (
  card,
  keyboardFocused = false
) => {
  await expect(card).toHaveAttribute('data-current', 'true');
  if (keyboardFocused) {
    await expect(card).toBeFocused();
    await expect(card).not.toHaveCSS('box-shadow', 'none');
  } else {
    await expect(card).toHaveCSS('box-shadow', 'none');
  }
  await expect(card).not.toHaveClass(/shadow-/);
  await expect(card).not.toHaveClass(/focus-visible:ring-inset/);

  const accent = card.getByTestId('timeline-frame-selected-accent');
  const title = card.getByText(/^Frame \d+$/);
  await expect(accent).toBeVisible();
  await expect(title).toBeVisible();

  const accentBox = await getRequiredBox(accent);
  const titleBox = await getRequiredBox(title);
  expect(accentBox.width).toBeGreaterThanOrEqual(1.5);
  expect(accentBox.width).toBeLessThanOrEqual(2.5);
  expect(titleBox.x - (accentBox.x + accentBox.width)).toBeGreaterThanOrEqual(
    8
  );
};

const getDirectedEdgeEndpointOffsets = async page =>
  graphCanvas(page).evaluate((svg, selector) => {
    const arrowheads = Array.from(
      svg.querySelectorAll('polygon[data-edge-arrowhead-id]')
    );
    const nodeCircles = Array.from(svg.querySelectorAll(selector))
      .map(circle => ({
        x: Number(circle.getAttribute('cx')),
        y: Number(circle.getAttribute('cy')),
        r: Number(circle.getAttribute('r')),
      }))
      .filter(
        circle =>
          Number.isFinite(circle.x) &&
          Number.isFinite(circle.y) &&
          Number.isFinite(circle.r)
      );

    return arrowheads
      .map(arrowhead => {
        const x = Number(arrowhead.getAttribute('data-edge-arrow-tip-x'));
        const y = Number(arrowhead.getAttribute('data-edge-arrow-tip-y'));
        if (!Number.isFinite(x) || !Number.isFinite(y) || !nodeCircles.length) {
          return null;
        }
        const nearest = nodeCircles.reduce((best, circle) => {
          const distance = Math.hypot(x - circle.x, y - circle.y);
          const offset = Math.abs(distance - circle.r);
          return !best || offset < best.offset
            ? { distance, radius: circle.r, offset }
            : best;
        }, null);
        return nearest;
      })
      .filter(Boolean);
  }, nodeCircleSelector);

const expectDirectedEdgesAnchored = async page => {
  await expect
    .poll(async () => {
      const offsets = await getDirectedEdgeEndpointOffsets(page);
      if (!offsets.length) return Number.POSITIVE_INFINITY;
      return Math.max(...offsets.map(offset => offset.offset));
    })
    .toBeLessThanOrEqual(1.25);

  const offsets = await getDirectedEdgeEndpointOffsets(page);
  expect(offsets.length).toBeGreaterThan(0);
};

const dragFirstGraphNode = async page => {
  const node = graphNodeCircles(page).first();
  await expect(node).toBeVisible();
  const box = await node.boundingBox();
  expect(box).not.toBeNull();

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width / 2 + 72,
    box.y + box.height / 2 + 36,
    {
      steps: 8,
    }
  );
  await page.mouse.up();
};

const dragLegend = async (page, { dx = -160, dy = -100 } = {}) => {
  const legend = page.getByTestId('custom-export-legend');
  await expect(legend).toBeVisible();
  const box = await legend.boundingBox();
  expect(box).not.toBeNull();

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width / 2 + dx,
    box.y + box.height / 2 + dy,
    { steps: 8 }
  );
  await page.mouse.up();

  await expect(legend).toHaveAttribute('data-legend-position', 'custom');
  return {
    x: Number(await legend.getAttribute('data-custom-position-x')),
    y: Number(await legend.getAttribute('data-custom-position-y')),
  };
};

const dragCaption = async (page, { dx = 160, dy = -100 } = {}) => {
  const caption = page.getByTestId('frame-caption-overlay');
  await expect(caption).toBeVisible();
  const box = await caption.boundingBox();
  expect(box).not.toBeNull();

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    box.x + box.width / 2 + dx,
    box.y + box.height / 2 + dy,
    { steps: 8 }
  );
  await page.mouse.up();

  return {
    x: Number(await caption.getAttribute('data-caption-position-x')),
    y: Number(await caption.getAttribute('data-caption-position-y')),
  };
};

const setRangeValue = async (page, label, value) => {
  await page
    .getByRole('slider', { name: label })
    .evaluate((input, nextValue) => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      if (valueSetter) valueSetter.call(input, String(nextValue));
      else input.value = String(nextValue);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
};

const commitInputValue = async (
  locator,
  value,
  expectedValue = String(value)
) => {
  await locator.fill(String(value));
  await locator.press('Enter');
  await expect(locator).toHaveValue(expectedValue);
};

const expectDownloadFrom = async ({ page, locator, filenamePattern }) => {
  const downloadPromise = page.waitForEvent('download');
  await locator.click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(filenamePattern);
  return download;
};

const readPngDimensions = async download => {
  const path = await download.path();
  expect(path).not.toBeNull();
  const buffer = await fs.readFile(path);
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
};

const readPptxPresentation = async download => {
  const path = await download.path();
  expect(path).not.toBeNull();
  const zip = await JSZip.loadAsync(await fs.readFile(path));
  const slidePaths = Object.keys(zip.files)
    .filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort(
      (left, right) =>
        Number(left.match(/slide(\d+)\.xml$/)?.[1]) -
        Number(right.match(/slide(\d+)\.xml$/)?.[1])
    );

  const slides = [];
  for (const slidePath of slidePaths) {
    const slideNumber = Number(slidePath.match(/slide(\d+)\.xml$/)?.[1]);
    const slideXml = await zip.file(slidePath)?.async('string');
    const relationshipsPath = `ppt/slides/_rels/slide${slideNumber}.xml.rels`;
    const relationshipsXml = await zip.file(relationshipsPath)?.async('string');
    expect(slideXml).toBeTruthy();
    expect(relationshipsXml).toBeTruthy();

    const imageTargets = Array.from(
      relationshipsXml.matchAll(/Target="\.\.\/media\/([^"]+)"/g),
      match => match[1]
    );
    expect(imageTargets).toHaveLength(1);
    const imageBytes = Buffer.from(
      await zip.file(`ppt/media/${imageTargets[0]}`)?.async('uint8array')
    );
    expect(imageBytes.subarray(1, 4).toString('ascii')).toBe('PNG');

    slides.push({
      description: slideXml.match(/\sdescr="([^"]*)"/)?.[1] ?? '',
      image: {
        width: imageBytes.readUInt32BE(16),
        height: imageBytes.readUInt32BE(20),
      },
    });
  }

  return slides;
};

const getRasterPixelHash = async (page, imageSource) =>
  page.evaluate(async source => {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = source;
    });
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 2166136261;
    for (let index = 0; index < pixels.length; index += 1) {
      hash ^= pixels[index];
      hash = Math.imul(hash, 16777619);
    }
    return {
      hash: hash >>> 0,
      width: canvas.width,
      height: canvas.height,
    };
  }, imageSource);

const readJsonDownload = async download => {
  const path = await download.path();
  expect(path).not.toBeNull();
  return JSON.parse(await fs.readFile(path, 'utf8'));
};

const getSvgRootAttribute = (svgText, name) => {
  const match = svgText.match(new RegExp(`\\s${name}="([^"]+)"`));
  return match?.[1] ?? null;
};

const getSvgViewBox = svgText => {
  const viewBoxText = getSvgRootAttribute(svgText, 'viewBox');
  expect(viewBoxText).not.toBeNull();
  const viewBox = viewBoxText.split(/\s+/).map(Number);
  expect(viewBox).toHaveLength(4);
  expect(viewBox.every(Number.isFinite)).toBe(true);
  return viewBox;
};

const getGraphViewTransform = svgText => {
  const transform = svgText.match(
    /data-graph-view-transform="true"[^>]*transform="([^"]+)"/
  )?.[1];
  expect(transform).toBeTruthy();
  const match = transform.match(
    /translate\(([-+\d.eE]+)[ ,]+([-+\d.eE]+)\)\s+scale\(([-+\d.eE]+)\)/
  );
  expect(match).not.toBeNull();
  return {
    x: Number(match[1]),
    y: Number(match[2]),
    zoom: Number(match[3]),
  };
};

const getVisibleWorldBounds = ({ x, y, zoom, width, height }) => ({
  minX: -x / zoom,
  minY: -y / zoom,
  maxX: (width - x) / zoom,
  maxY: (height - y) / zoom,
});

const getMappedBounds = (worldBounds, viewState) => ({
  minX: worldBounds.minX * viewState.zoom + viewState.x,
  minY: worldBounds.minY * viewState.zoom + viewState.y,
  maxX: worldBounds.maxX * viewState.zoom + viewState.x,
  maxY: worldBounds.maxY * viewState.zoom + viewState.y,
});

const expectReasonableFittedViewBox = svgText => {
  const viewBox = getSvgViewBox(svgText);
  expect(viewBox[2]).toBeGreaterThan(0);
  expect(viewBox[3]).toBeGreaterThan(0);
  expect(viewBox[2]).toBeLessThan(1800);
  expect(viewBox[3]).toBeLessThan(1200);
  return viewBox;
};

const expectSlideFramedSvg = svgText => {
  expect(getSvgRootAttribute(svgText, 'data-export-framing')).toBe('slide');
  expect(getSvgRootAttribute(svgText, 'width')).toBe('1040');
  expect(getSvgRootAttribute(svgText, 'height')).toBe('585');
  const viewBox = expectReasonableFittedViewBox(svgText);
  expect(viewBox[2] / viewBox[3]).toBeCloseTo(1040 / 585, 3);
};

const getPreviewSvgText = async page => {
  const previewImage = await expectExportPreview(page);
  return previewImage.evaluate(async image => (await fetch(image.src)).text());
};

const getSvgPresentationState = async (page, svgText) =>
  page.evaluate(
    ({ text, selector }) => {
      const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
      const firstNode = doc.querySelector(selector);
      const firstEdge =
        doc.querySelector('path[data-edge-path-id="e0"]') ??
        doc.querySelector('path[data-edge-path-id]');
      const edgeSelectionUnderlays = doc.querySelectorAll(
        '[data-edge-selection-underlay-id]'
      );

      return {
        firstNode: firstNode
          ? {
              r: Number(firstNode.getAttribute('r')),
              strokeWidth: Number(firstNode.getAttribute('stroke-width')),
              stroke: firstNode.getAttribute('stroke'),
            }
          : null,
        firstEdge: firstEdge
          ? {
              stroke: firstEdge.getAttribute('stroke'),
              strokeWidth: Number(firstEdge.getAttribute('stroke-width')),
            }
          : null,
        edgeSelectionUnderlayCount: edgeSelectionUnderlays.length,
      };
    },
    { text: svgText, selector: nodeCircleSelector }
  );

const expandLegendEditor = async page => {
  const editToggle = page.getByTestId('custom-legend-edit-toggle');
  const modal = page.getByTestId('custom-legend-modal');
  await expect(editToggle).toBeVisible();
  if (!(await modal.isVisible())) {
    await editToggle.click();
  }
  await expect(modal).toBeVisible();
  await expect(page.getByTestId('custom-legend-editor')).toBeVisible();
};

const closeLegendEditor = async page => {
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByTestId('custom-legend-modal')).toBeHidden();
};

const openImportMenu = async page => {
  await page.getByTestId('open-import-menu').click();
  await expect(page.getByTestId('import-menu-modal')).toBeVisible();
  return page.getByTestId('import-menu-modal');
};

const openEdgeListParser = async page => {
  const importMenu = await openImportMenu(page);
  await importMenu
    .getByRole('button', { name: 'Paste / Import Edge List' })
    .click();
  const parserModal = page.getByTestId('parser-modal');
  await expect(parserModal).toBeVisible();
  return parserModal;
};

const openExportMenu = async page => {
  await page.getByTestId('open-export-menu').click();
  await expect(page.getByTestId('export-menu-modal')).toBeVisible();
  return page.getByTestId('export-menu-modal');
};

const expectExportPreview = async page => {
  const previewSection = page.getByTestId('export-preview-section');
  const previewImage = page.getByTestId('export-preview-image');
  await expect(previewSection).toBeVisible();
  await expect(previewImage).toBeVisible();
  await expect
    .poll(() =>
      previewImage.evaluate(
        image =>
          image.complete && image.naturalWidth > 0 && image.naturalHeight > 0
      )
    )
    .toBe(true);
  return previewImage;
};

const closeExportMenu = async page => {
  await page
    .getByTestId('export-menu-modal')
    .getByRole('button', { name: 'Close', exact: true })
    .last()
    .click();
  await expect(page.getByTestId('export-menu-modal')).toBeHidden();
};

const fixturePath = name =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

// Exercise legacy description-only captions independently of the curated
// presets, which now carry separate presenter notes and display captions.
const legacyCaptionSteps = GRAPH_PRESETS.bfs.steps.map((step, index) => {
  const { captionText, ...legacy } = step;
  return {
    ...legacy,
    description:
      index === 0
        ? 'BFS · Queue: A'
        : index === 1
          ? 'Visit A · Queue: empty'
          : captionText,
  };
});

const educationalPresets = Object.entries(GRAPH_PRESETS).map(
  ([value, preset]) => ({
    value,
    firstDescription: preset.steps[0].description,
    secondDescription: preset.steps[1].description,
  })
);
const presetLegends = Object.entries(GRAPH_PRESETS).map(([value, preset]) => ({
  value,
  title: preset.legend.title,
  entries: preset.legend.entries.map(e => e.label),
}));

const pastedProject = {
  format: 'graph-viz-project',
  version: 1,
  exportedAt: '2026-06-21T00:00:00.000Z',
  graph: {
    nodes: [
      { id: 'A', label: 'Pasted A', x: 320, y: 280, visible: true },
      { id: 'B', label: 'Pasted B', x: 560, y: 280, visible: true },
    ],
    edges: [
      {
        id: 'AB',
        from: 'A',
        to: 'B',
        directed: true,
        label: '1',
        color: '#64748B',
        visible: true,
        duration: 450,
      },
    ],
  },
  timeline: {
    currentFrame: 0,
    steps: [
      {
        id: 'step-0',
        description: 'Pasted JSON import test',
        durationMs: 600,
        showCaption: true,
        nodeOverrides: {},
        edgeOverrides: {},
      },
    ],
  },
  settings: {
    edgeRouting: 'straight',
    snapEnabled: true,
    showGrid: false,
    captionOverlay: {
      enabled: false,
      position: { x: 0.2, y: 0.7 },
    },
    lockCanvas: true,
    viewState: null,
    globalSettings: {
      forceStrength: 1,
      edgeCurvature: 46,
      nodeSize: 24,
      edgeWidth: 2.2,
    },
  },
};

const localDraftStorageKey = 'graph-viz:editor:draft:v1';
const recoveryDraftEnvelope = {
  format: 'graph-viz-local-draft',
  version: 1,
  savedAt: '2026-08-01T12:34:56.000Z',
  project: {
    ...pastedProject,
    settings: {
      ...pastedProject.settings,
      lockCanvas: false,
      viewState: { zoom: 2.6, x: -1800, y: -1400 },
    },
    graph: {
      ...pastedProject.graph,
      nodes: pastedProject.graph.nodes.map((node, index) =>
        index === 0 ? { ...node, label: 'Recovered Start' } : node
      ),
    },
    timeline: {
      ...pastedProject.timeline,
      currentFrame: 1,
      steps: [
        {
          ...pastedProject.timeline.steps[0],
          description: 'Earlier recovered frame',
        },
        {
          ...pastedProject.timeline.steps[0],
          id: 'step-1',
          description: 'Recovered browser draft',
        },
      ],
    },
  },
};

test.describe('Graph Studio desktop smoke', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('paints the saved theme and settled graph viewport on reload', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem('theme', 'dark');
      window.__graphStudioStartupFrames = [];
      let previousSignature = '';
      const captureFrame = () => {
        const svg = document.querySelector('[data-testid="graph-canvas-svg"]');
        const transform = svg
          ?.querySelector('[data-graph-view-transform="true"]')
          ?.getAttribute('transform');
        const viewReady = svg?.getAttribute('data-view-ready') === 'true';
        const stageTransform = svg
          ? getComputedStyle(svg.parentElement?.parentElement).transform
          : undefined;
        const frame = {
          theme: document.documentElement.dataset.themeReady,
          dark: document.documentElement.classList.contains('dark'),
          background: getComputedStyle(document.documentElement)
            .backgroundColor,
          transform: viewReady ? transform : undefined,
          stageTransform,
        };
        const signature = JSON.stringify(frame);
        if (signature !== previousSignature) {
          window.__graphStudioStartupFrames.push(frame);
          previousSignature = signature;
        }
        if (performance.now() < 5000) requestAnimationFrame(captureFrame);
      };
      requestAnimationFrame(captureFrame);
    });

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await page.waitForTimeout(150);

    const startupFrames = await page.evaluate(
      () => window.__graphStudioStartupFrames
    );
    expect(startupFrames.length).toBeGreaterThan(0);
    expect(startupFrames.every(frame => frame.theme === 'dark')).toBe(true);
    expect(startupFrames.every(frame => frame.dark)).toBe(true);
    expect(
      startupFrames.every(frame => frame.background === 'rgb(18, 18, 18)')
    ).toBe(true);
    const paintedTransforms = startupFrames
      .map(frame => frame.transform)
      .filter(Boolean);
    expect(paintedTransforms.length).toBeGreaterThan(0);
    expect(new Set(paintedTransforms).size).toBe(1);
    expect(
      startupFrames
        .filter(frame => frame.stageTransform)
        .every(frame => frame.stageTransform === 'none')
    ).toBe(true);
  });

  test('loads the app shell without unexpected browser errors', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');

    await expect(page).toHaveTitle(/Graph Studio/);
    await expect(
      page.getByTestId('graph-studio-root').or(page.locator('main'))
    ).toBeVisible();
    await expect(page.getByText('Graph Studio', { exact: true })).toBeVisible();
    await expect(
      page
        .getByText(
          'Create and export graph animations for algorithm explanations.'
        )
        .first()
    ).toBeVisible();
    await expect(page.getByAltText('USACO Guide Logo')).toBeVisible();
    await expect(page.getByText('Build', { exact: true })).toBeVisible();
    for (const tool of ['Select', 'Pan', 'Add Node', 'Draw Edge']) {
      await expect(page.getByRole('button', { name: tool })).toBeVisible();
    }
    await expect(
      leftSidebar(page).getByText('Edge Routing', { exact: true })
    ).toHaveCount(0);
    await expect(
      propertyPanel(page).getByText('INSPECTOR', { exact: true })
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText('Canvas settings')
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText('Project', { exact: true })
    ).toHaveCount(0);
    await expect(propertyPanel(page).getByLabel('Edge routing')).toHaveValue(
      'straight'
    );
    await expect(page.getByText('Timeline')).toBeVisible();
    await expect(graphCanvas(page)).toBeVisible();
    await expect(
      page
        .getByTestId('timeline-panel')
        .getByRole('button', { name: 'Play timeline' })
    ).toBeVisible();
    await page.getByRole('button', { name: 'How frame editing works' }).focus();
    await expect(page.getByTestId('timeline-temporal-help-tooltip')).toHaveText(
      'Each frame can change appearance and visibility. Labels, positions, and canvas settings stay shared across the project. New nodes and edges start on the frame where you add them.'
    );
    await expect(
      page.getByTestId('left-sidebar').getByRole('button', { name: 'Play' })
    ).toHaveCount(0);
    await expect(page.getByText(/item\(s\) selected/)).toHaveCount(0);
    await expect(page.getByTestId('local-draft-status')).toHaveText(
      'Local recovery ready'
    );
    await expect
      .poll(async () => {
        const bounds = await getRenderedContentViewportBounds(page);
        if (!bounds) return false;
        const horizontalError =
          bounds.left + bounds.right - bounds.viewportWidth;
        const verticalError =
          bounds.top + bounds.bottom - bounds.viewportHeight;
        return (
          Math.abs(horizontalError) <= 0.5 && Math.abs(verticalError) <= 0.5
        );
      })
      .toBe(true);

    expect(errors).toEqual([]);
  });

  test('automatically restores and autosaves a validated browser draft', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);
    await page.addInitScript(
      ({ key, envelope }) => {
        if (!window.localStorage.getItem(key)) {
          window.localStorage.setItem(key, JSON.stringify(envelope));
        }
      },
      { key: localDraftStorageKey, envelope: recoveryDraftEnvelope }
    );

    await page.goto('/');
    await expect(page.getByTestId('local-draft-recovery-modal')).toHaveCount(0);
    await expect(page.getByText('Local draft restored')).toBeVisible();
    await expect(
      graphCanvas(page).locator('[data-node-label-id="A"]')
    ).toContainText('Recovered Start');
    const description = page.getByPlaceholder(
      'Describe what happens on this frame...'
    );
    await expect(description).toHaveValue('Recovered browser draft');
    await expect(page.getByTestId('local-draft-status')).toContainText(
      'Restored locally'
    );
    await expect
      .poll(async () => {
        const bounds = await getRenderedContentViewportBounds(page);
        return Boolean(
          bounds &&
          bounds.left >= 20 &&
          bounds.top >= 20 &&
          bounds.right <= bounds.viewportWidth - 20 &&
          bounds.bottom <= bounds.viewportHeight - 20
        );
      })
      .toBe(true);
    const recoveredZoom = Number(
      await graphCanvas(page).getAttribute('data-view-zoom')
    );
    expect(recoveredZoom).toBeGreaterThanOrEqual(0.8);
    expect(recoveredZoom).toBeLessThanOrEqual(1);

    await page.waitForTimeout(1000);
    await expect
      .poll(() =>
        page.evaluate(
          key => JSON.parse(window.localStorage.getItem(key)).savedAt,
          localDraftStorageKey
        )
      )
      .toBe(recoveryDraftEnvelope.savedAt);

    await description.fill('Recovered and autosaved');
    await expect(page.getByTestId('local-draft-status')).toContainText(
      'Saving local draft'
    );
    await expect
      .poll(() =>
        page.evaluate(
          key =>
            JSON.parse(window.localStorage.getItem(key)).project.timeline
              .steps[1].description,
          localDraftStorageKey
        )
      )
      .toBe('Recovered and autosaved');
    await expect
      .poll(() =>
        page.evaluate(
          key =>
            Object.prototype.hasOwnProperty.call(
              JSON.parse(window.localStorage.getItem(key)).project.settings,
              'viewState'
            ),
          localDraftStorageKey
        )
      )
      .toBe(false);
    await expect(page.getByTestId('local-draft-status')).toContainText(
      'Saved locally'
    );

    await page.reload();
    await expect(description).toHaveValue('Recovered and autosaved');
    await expect(page.getByTestId('local-draft-status')).toContainText(
      'Restored locally'
    );

    await choosePreset(page, 'blank');
    await expect(
      page.getByPlaceholder('Describe what happens on this frame...')
    ).toHaveValue('');
    await expect(graphNodeCircles(page)).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(
          key =>
            JSON.parse(window.localStorage.getItem(key)).project.graph.nodes
              .length,
          localDraftStorageKey
        )
      )
      .toBe(0);

    await page.reload();
    await expect(graphNodeCircles(page)).toHaveCount(0);
    await expect(
      page.getByPlaceholder('Describe what happens on this frame...')
    ).toHaveValue('');

    await choosePreset(page, 'bfs');
    await expect
      .poll(() =>
        page.evaluate(key => {
          const stored = window.localStorage.getItem(key);
          return stored ? JSON.parse(stored).project.timeline.steps.length : 0;
        }, localDraftStorageKey)
      )
      .toBeGreaterThan(1);
    await expect(page.getByTestId('local-draft-status')).toContainText(
      'Saved locally'
    );

    expect(errors).toEqual([]);
  });

  test('keeps a persistent warning when browser draft storage fails', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);
    await page.addInitScript(key => {
      const originalSetItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function setItem(storageKey, value) {
        if (storageKey === key) throw new DOMException('Quota exceeded');
        return originalSetItem.call(this, storageKey, value);
      };
    }, localDraftStorageKey);

    await page.goto('/');
    await page
      .getByPlaceholder('Describe what happens on this frame...')
      .fill('Trigger local save failure');
    await expect(page.getByTestId('local-draft-status')).toHaveText(
      'Recovery draft could not be saved. Export the project to avoid losing work.'
    );
    await expect(page.getByTestId('local-draft-status')).toHaveAttribute(
      'role',
      'alert'
    );
    expect(errors).toEqual([]);
  });

  test('keeps an unreadable draft downloadable while saving new edits', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);
    await page.addInitScript(key => {
      if (localStorage.getItem(key) === null) {
        localStorage.setItem(key, '{ broken draft');
      }
    }, localDraftStorageKey);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    const backup = page.getByRole('button', {
      name: 'Download draft backup',
      exact: true,
    });
    await expect(backup).toBeVisible();
    const description = page.getByPlaceholder(
      'Describe what happens on this frame...'
    );
    await description.fill('New work');
    await expect(page.getByTestId('local-draft-status')).toContainText(
      'Saved locally'
    );
    await page.reload();
    await expect(description).toHaveValue('New work');
    const downloading = page.waitForEvent('download');
    await backup.click();
    const download = await downloading;
    expect(await fs.readFile(await download.path(), 'utf8')).toBe(
      '{ broken draft'
    );
    expect(errors).toEqual([]);
  });

  test('supports core graph, layout, preset, timeline, import, and script flows', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.addInitScript(() => {
      window.localStorage.setItem('theme', 'light');
    });
    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await expect(page.getByTestId('tool-button-select')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await expect(page.getByTestId('tool-button-select')).toHaveCSS(
      'background-color',
      'rgb(15, 39, 71)'
    );
    const modeGuidance = page.getByTestId('tool-mode-guidance');
    const editScope = page.getByTestId('timeline-edit-scope');
    await expect(page.getByTestId('canvas-hud-stack')).toHaveCount(0);
    await expect(
      page.getByText('Shift-click to select multiple nodes', { exact: true })
    ).toHaveCount(0);
    await expect(page.getByTestId('canvas-mode-indicator')).toHaveCount(0);
    await expect(modeGuidance).toHaveCount(0);
    await expect(editScope).toHaveCount(0);
    await expect(page.getByTestId('current-mode-indicator')).toHaveCount(0);

    const themeToggle = page.getByRole('button', { name: 'Toggle theme' });
    await themeToggle.click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await themeToggle.click();
    await expect(page.locator('html')).not.toHaveClass(/dark/);

    const graphNodes = graphNodeCircles(page);
    const initialNodeCount = await graphNodes.count();
    await graphCanvas(page).dblclick({ position: { x: 24, y: 24 } });
    await expect(graphNodes).toHaveCount(initialNodeCount);
    await graphNodes.first().dblclick();
    await expect(graphNodes).toHaveCount(initialNodeCount);
    await graphCanvas(page)
      .locator('[data-edge-hit-target-id]')
      .first()
      .dblclick();
    await expect(graphNodes).toHaveCount(initialNodeCount);
    await page.getByRole('button', { name: 'Add Node' }).click();
    await expect(page.getByTestId('tool-button-add')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await expect(modeGuidance).toHaveText('Click canvas');
    await expect(editScope).toHaveText('New items start on Frame 1');
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'add');
    await graphCanvas(page).click({ position: { x: 8, y: 8 } });
    await expect(graphNodes).toHaveCount(initialNodeCount + 1);
    await expect(page.getByText(/Node \d+ added/)).toBeVisible();
    await page.waitForTimeout(4200);
    await expect(page.getByTestId('graph-studio-status')).toHaveCount(0);
    await expect(graphCanvas(page)).toBeVisible();

    await page.getByTestId('tool-button-select').click();
    await graphCanvas(page).click({ position: { x: 8, y: 8 } });
    await page.getByRole('button', { name: 'Draw Edge' }).click();
    await expect(page.getByTestId('tool-button-draw')).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await expect(modeGuidance).toHaveText(/^Source \d+ → choose target$/);
    await expect(modeGuidance).toHaveAttribute(
      'aria-label',
      /Source node \d+ selected; choose target/
    );
    await expect(editScope).toHaveText('New items start on Frame 1');
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'draw');
    await page.getByTestId('tool-button-select').click();
    await expect(modeGuidance).toHaveCount(0);
    await expect(editScope).toHaveCount(0);

    const showGrid = page.getByRole('checkbox', { name: 'Show Grid' });
    const snapToGrid = page.getByRole('checkbox', { name: 'Snap to Grid' });
    const lockView = page.getByRole('checkbox', { name: 'Lock View' });
    const fitViewButton = page.getByRole('button', { name: 'Fit View' });
    const zoomOutButton = page.getByRole('button', { name: 'Zoom Out' });
    const zoomValueInput = page.getByLabel('Zoom percent');
    const zoomInButton = page.getByRole('button', { name: 'Zoom In' });
    const zoomRow = page.getByTestId('view-canvas-zoom-row');
    const zoomField = page.getByTestId('zoom-percent-field');
    const zoomValue = page.getByTestId('zoom-percent-value');
    const forceStrengthControl = page.getByTestId('force-strength-control');
    const forceStrengthSlider = page.getByRole('slider', {
      name: 'Force strength',
    });
    const forceStrengthValue = page.getByLabel('Force strength value');
    const gridLayer = graphCanvas(page).locator('[data-testid="graph-grid"]');
    await expect(lockView).not.toBeChecked();
    await expect(showGrid).toBeChecked();
    await expect(snapToGrid).toBeChecked();
    await expect(gridLayer).toBeVisible();
    await expect(gridLayer).toHaveAttribute('data-snap-enabled', 'true');
    await showGrid.uncheck();
    await expect(showGrid).not.toBeChecked();
    await expect(snapToGrid).not.toBeChecked();
    await expect(gridLayer).toHaveCount(0);
    await snapToGrid.check();
    await expect(showGrid).toBeChecked();
    await expect(snapToGrid).toBeChecked();
    await expect(gridLayer).toBeVisible();
    await expect(gridLayer).toHaveAttribute('data-snap-enabled', 'true');
    await expect(fitViewButton).toBeEnabled();
    await expect(zoomValueInput).toBeVisible();
    await expect(zoomValue).toHaveText(/%$/);
    await expect
      .poll(() =>
        zoomRow.evaluate(element => {
          const style = window.getComputedStyle(element);
          return [
            style.borderTopWidth,
            style.borderRightWidth,
            style.borderBottomWidth,
            style.borderLeftWidth,
          ];
        })
      )
      .toEqual(['0px', '0px', '0px', '0px']);
    const assertZoomRowLayout = async () => {
      await expect
        .poll(async () => {
          const rowBox = await zoomRow.boundingBox();
          const zoomValueBox = await zoomValue.boundingBox();
          const boxes = await Promise.all(
            [fitViewButton, zoomOutButton, zoomField, zoomInButton].map(
              locator => locator.boundingBox()
            )
          );
          if (!rowBox || !zoomValueBox || boxes.some(box => !box)) {
            return false;
          }
          const centers = boxes.map(box => box.y + box.height / 2);
          const minCenter = Math.min(...centers);
          const maxCenter = Math.max(...centers);
          const rowLeftInset = boxes[0].x - rowBox.x;
          const rowRightInset =
            rowBox.x + rowBox.width - (boxes[3].x + boxes[3].width);
          const zoomFieldCenter = boxes[2].x + boxes[2].width / 2;
          const zoomValueCenter = zoomValueBox.x + zoomValueBox.width / 2;
          const controlsInsideRow = boxes.every(
            box =>
              box.x >= rowBox.x &&
              box.y >= rowBox.y &&
              box.x + box.width <= rowBox.x + rowBox.width &&
              box.y + box.height <= rowBox.y + rowBox.height
          );
          return (
            controlsInsideRow &&
            maxCenter - minCenter <= 3 &&
            boxes[0].width >= 60 &&
            boxes[0].height >= 35 &&
            boxes[0].height <= 38 &&
            Math.abs(boxes[1].width - boxes[3].width) <= 1 &&
            boxes[1].width >= 35 &&
            boxes[1].width <= 38 &&
            boxes[2].width >= 63 &&
            boxes[2].width <= 65 &&
            Math.abs(zoomFieldCenter - zoomValueCenter) <= 1 &&
            rowLeftInset <= 1 &&
            rowRightInset <= 1
          );
        })
        .toBe(true);
    };
    const assertForceStrengthLayout = async () => {
      await expect
        .poll(async () => {
          const rowBox = await forceStrengthControl.boundingBox();
          const labelBox = await forceStrengthControl
            .getByText('Force strength')
            .boundingBox();
          const sliderBox = await forceStrengthSlider.boundingBox();
          const valueBox = await forceStrengthValue.boundingBox();
          if (!rowBox || !labelBox || !sliderBox || !valueBox) return false;
          const labelCenter = labelBox.y + labelBox.height / 2;
          const sliderCenter = sliderBox.y + sliderBox.height / 2;
          const valueCenter = valueBox.y + valueBox.height / 2;
          const valueTextAlign = await forceStrengthValue.evaluate(
            element => window.getComputedStyle(element).textAlign
          );
          const sliderValueGap = valueBox.x - (sliderBox.x + sliderBox.width);
          const controlsInsideRow = [labelBox, sliderBox, valueBox].every(
            box =>
              box.x >= rowBox.x &&
              box.y >= rowBox.y &&
              box.x + box.width <= rowBox.x + rowBox.width &&
              box.y + box.height <= rowBox.y + rowBox.height
          );
          return (
            controlsInsideRow &&
            valueTextAlign === 'center' &&
            valueBox.width >= 39 &&
            valueBox.width <= 41 &&
            sliderBox.width >= 56 &&
            sliderBox.width <= 90 &&
            sliderValueGap >= 6 &&
            sliderValueGap <= 10 &&
            Math.abs(labelCenter - valueCenter) <= 7 &&
            Math.abs(sliderCenter - valueCenter) <= 2 &&
            valueBox.x + valueBox.width - rowBox.x <= 230
          );
        })
        .toBe(true);
    };
    await assertZoomRowLayout();
    await assertForceStrengthLayout();
    const initialZoomFieldBox = await getRequiredBox(zoomField);
    const initialZoomOutBox = await getRequiredBox(zoomOutButton);
    const initialZoomInBox = await getRequiredBox(zoomInButton);
    for (const zoomPercent of [100, 124, 250]) {
      await commitInputValue(zoomValueInput, zoomPercent);
      await expect(zoomValue).toHaveText(`${zoomPercent}%`);
      const zoomFieldBox = await getRequiredBox(zoomField);
      const zoomOutBox = await getRequiredBox(zoomOutButton);
      const zoomInBox = await getRequiredBox(zoomInButton);
      expect(
        Math.abs(zoomFieldBox.width - initialZoomFieldBox.width)
      ).toBeLessThanOrEqual(1);
      expect(Math.abs(zoomOutBox.x - initialZoomOutBox.x)).toBeLessThanOrEqual(
        1
      );
      expect(Math.abs(zoomInBox.x - initialZoomInBox.x)).toBeLessThanOrEqual(1);
      await assertZoomRowLayout();
    }
    const html = page.locator('html');
    const initiallyDark = await html.evaluate(element =>
      element.classList.contains('dark')
    );
    await themeToggle.click();
    await expect
      .poll(() => html.evaluate(element => element.classList.contains('dark')))
      .toBe(!initiallyDark);
    await assertZoomRowLayout();
    await themeToggle.click();
    await expect
      .poll(() => html.evaluate(element => element.classList.contains('dark')))
      .toBe(initiallyDark);
    const zoomBefore = Number(
      await graphCanvas(page).getAttribute('data-view-zoom')
    );
    await zoomInButton.click();
    await expect
      .poll(async () =>
        Number(await graphCanvas(page).getAttribute('data-view-zoom'))
      )
      .toBeGreaterThan(zoomBefore);
    await fitViewButton.click();
    await expect(graphCanvas(page)).toBeVisible();
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'View fit to graph'
    );
    await lockView.check();
    await expect(fitViewButton).toBeDisabled();
    await expect(fitViewButton).toHaveAttribute(
      'title',
      'Unlock view to change the viewport'
    );
    await expect(zoomInButton).toBeDisabled();
    await expect(page.getByTestId('view-lock-indicator')).toHaveText(
      'View locked'
    );
    await expect(page.getByTestId('viewport-lock-helper')).toHaveText(
      'Unlock view to change the viewport'
    );
    const lockedViewBeforeAdd = await getCanvasViewSnapshot(page);
    const nodeGroups = graphCanvas(page).locator('[data-node-id]');
    const countUniqueNodeIds = () =>
      nodeGroups.evaluateAll(
        nodes => new Set(nodes.map(node => node.dataset.nodeId)).size
      );
    const nodeCountBeforeLockedAdd = await countUniqueNodeIds();
    await page.getByRole('button', { name: 'Add Node' }).click();
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'add');
    await graphCanvas(page).click({ position: { x: 700, y: 120 } });
    await expect.poll(countUniqueNodeIds).toBe(nodeCountBeforeLockedAdd + 1);
    await expect
      .poll(() => getCanvasViewSnapshot(page))
      .toEqual(lockedViewBeforeAdd);
    await lockView.uncheck();
    await expect(page.getByTestId('view-lock-indicator')).toHaveCount(0);

    await page.getByRole('button', { name: 'Pan' }).click();
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'pan');
    await expect(modeGuidance).toHaveText('Drag canvas');
    const viewBeforePan = [
      await graphCanvas(page).getAttribute('data-view-x'),
      await graphCanvas(page).getAttribute('data-view-y'),
    ].join(',');
    const canvasBox = await graphCanvas(page).boundingBox();
    expect(canvasBox).not.toBeNull();
    await page.mouse.move(canvasBox.x + 24, canvasBox.y + 24);
    await page.mouse.down();
    await page.mouse.move(canvasBox.x + 84, canvasBox.y + 64, { steps: 6 });
    await page.mouse.up();
    await expect
      .poll(async () =>
        [
          await graphCanvas(page).getAttribute('data-view-x'),
          await graphCanvas(page).getAttribute('data-view-y'),
        ].join(',')
      )
      .not.toBe(viewBeforePan);
    await page.getByTestId('tool-button-select').click();

    for (const layout of ['Circle', 'Tree', 'Force']) {
      await page.getByRole('button', { name: layout, exact: true }).click();
      await expect(graphCanvas(page)).toBeVisible();
      if (layout === 'Force') {
        await expect(page.getByTestId('graph-studio-status')).toHaveText(
          'Applied Force layout at 1.0 strength'
        );
      }
    }

    await choosePreset(page, 'bfs');
    await page.getByTestId('tool-button-select').click();
    await graphCanvas(page).click({ position: { x: 8, y: 8 } });
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await commitInputValue(zoomValueInput, 180);
    const zoomBeforeForceRefit =
      await graphCanvas(page).getAttribute('data-view-zoom');
    const geometryBeforeForceStrengthChange = JSON.stringify(
      await getNodePositionSnapshot(page)
    );
    await setRangeValue(page, 'Force strength', 0.2);
    await expect(page.getByTestId('force-strength-guidance')).toHaveText(
      'Applied on the next Force pass.'
    );
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'Force strength 0.2 set for the next Force layout'
    );
    expect(JSON.stringify(await getNodePositionSnapshot(page))).toBe(
      geometryBeforeForceStrengthChange
    );
    await page.getByRole('button', { name: 'Force', exact: true }).click();
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'Applied Force layout at 0.2 strength'
    );
    await expect
      .poll(() => graphCanvas(page).getAttribute('data-view-zoom'))
      .not.toBe(zoomBeforeForceRefit);
    const lowForcePositions = await getNodePositionSnapshot(page);
    await choosePreset(page, 'bfs');
    await setRangeValue(page, 'Force strength', 2);
    await page.getByRole('button', { name: 'Force', exact: true }).click();
    await expect
      .poll(async () => JSON.stringify(await getNodePositionSnapshot(page)))
      .not.toBe(JSON.stringify(lowForcePositions));

    for (const preset of ['bfs', 'dfs', 'dijkstra']) {
      await choosePreset(page, preset);
    }

    await expect(
      propertyPanel(page).getByText('Canvas settings')
    ).toBeVisible();
    await graphNodes.first().click();
    await expect(
      propertyPanel(page).getByText('Node properties')
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText('Project details', { exact: true })
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText(/^Appearance on Frame \d+$/)
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText('Shared by every frame.', { exact: true })
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByLabel('Visibility change scope')
    ).toHaveValue('frame');
    await expect(
      propertyPanel(page)
        .getByText('Different on this frame', { exact: true })
        .first()
    ).toBeVisible();
    await expect(
      propertyPanel(page)
        .getByRole('button', {
          name: 'Use project value',
        })
        .first()
    ).toBeVisible();
    await expect(
      propertyPanel(page)
        .getByRole('button', {
          name: 'Use on every frame',
        })
        .first()
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText('All frames', { exact: true })
    ).toHaveCount(0);
    await expect(propertyPanel(page).getByText('Node Details')).toHaveCount(0);
    await graphCanvas(page)
      .locator('path[stroke="rgba(0,0,0,0)"]')
      .first()
      .click();
    await expect(
      propertyPanel(page).getByText('Edge properties')
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText('Project details', { exact: true })
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText(/^Appearance on Frame \d+$/)
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByLabel('Visibility change scope')
    ).toHaveValue('frame');
    await expect(propertyPanel(page).getByText('Edge Details')).toHaveCount(0);
    await graphCanvas(page).click({ position: { x: 8, y: 8 } });
    await expect(
      propertyPanel(page).getByText('Canvas settings')
    ).toBeVisible();

    await choosePreset(page, 'bfs');
    const frameCounter = page.getByTestId('timeline-frame-counter');
    const initialFrameCounter = await frameCounter.textContent();
    await page.getByRole('button', { name: 'Play timeline' }).click();
    await expect(
      page.getByRole('button', { name: 'Pause timeline' })
    ).toBeVisible();
    await expect
      .poll(async () => frameCounter.textContent(), { timeout: 3000 })
      .not.toBe(initialFrameCounter);
    await page.getByRole('button', { name: 'Pause timeline' }).click();
    await expect(
      page.getByRole('button', { name: 'Play timeline' })
    ).toBeVisible();

    const frameLabels = page.getByText(/^Frame \d+$/);
    const initialFrameCount = await frameLabels.count();

    await page.getByRole('button', { name: '+ Keyframe' }).click();
    await expect(frameLabels).toHaveCount(initialFrameCount + 1);
    await page.getByRole('button', { name: 'Duplicate' }).click();
    await expect(frameLabels).toHaveCount(initialFrameCount + 2);
    await page.getByRole('button', { name: 'Delete' }).click();
    await expect(frameLabels).toHaveCount(initialFrameCount + 1);

    const frameDescription = page.getByPlaceholder(
      'Describe what happens on this frame...'
    );
    const descriptionRow = page.getByTestId('frame-description-row');
    const timelinePanel = page.getByTestId('timeline-panel');
    const descriptionBox = await descriptionRow.boundingBox();
    const timelineBox = await timelinePanel.boundingBox();
    expect(descriptionBox).not.toBeNull();
    expect(timelineBox).not.toBeNull();
    expect(
      timelineBox.y +
        timelineBox.height -
        (descriptionBox.y + descriptionBox.height)
    ).toBeGreaterThanOrEqual(0);
    await frameDescription.fill('Smoke test frame');
    await expect(frameDescription).toHaveValue('Smoke test frame');

    await graphNodes.first().click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    const importMenu = await openImportMenu(page);
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await importMenu
      .getByRole('button', { name: 'Paste / Import Edge List' })
      .click();
    await expect(page.getByText('Import Edge List')).toBeVisible();
    await expect(page.getByTestId('parser-modal')).toHaveAttribute(
      'data-modal-frame',
      'true'
    );
    await page.locator('textarea').last().fill('3 3\n0 1\n1 2\n2 0');
    await page.getByRole('button', { name: 'Generate graph' }).click();
    await expect(page.getByText('Import Edge List')).toBeHidden();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(graphCanvas(page)).toBeVisible();

    await choosePreset(page, 'bfs');
    await page.getByRole('button', { name: 'Script Mode' }).click();
    await expect(page.getByText('Script Mode (Trace Recorder)')).toBeVisible();
    await expect(page.getByTestId('script-modal')).toHaveAttribute(
      'data-modal-frame',
      'true'
    );
    await expect(
      page.getByText(/Script Mode executes local JavaScript/)
    ).toBeVisible();
    await expect(
      page.getByLabel('Load script example').locator('option[value=""]')
    ).toHaveText('Load script example...');
    await page.getByRole('button', { name: 'Generate timeline' }).click();
    await expect(page.getByText('Script Mode (Trace Recorder)')).toBeHidden();
    await expect(graphCanvas(page)).toBeVisible();
    await expect(page.getByText(/Script generated \d+ frames/)).toBeVisible();

    await page.getByRole('button', { name: 'Script Mode' }).click();
    await expect(page.getByText('Script Mode (Trace Recorder)')).toBeVisible();
    const scriptModal = page.getByTestId('script-modal');
    const scriptEditor = scriptModal.locator('textarea');
    const scriptOutputArea = page.getByTestId('script-output-area');
    const outputBoxBeforeError = await scriptOutputArea.boundingBox();
    await scriptEditor.fill('wow');
    await page.getByRole('button', { name: 'Generate timeline' }).click();
    await expect(scriptModal.getByRole('alert')).toContainText(
      'Script error: wow is not defined'
    );
    await expect(scriptEditor).toHaveValue('wow');
    await expect(scriptModal.getByRole('alert')).toHaveCount(1);
    const outputBoxAfterError = await scriptOutputArea.boundingBox();
    expect(outputBoxBeforeError).not.toBeNull();
    expect(outputBoxAfterError).not.toBeNull();
    expect(outputBoxAfterError.y).toBeCloseTo(outputBoxBeforeError.y, 0);
    expect(outputBoxAfterError.height).toBeCloseTo(
      outputBoxBeforeError.height,
      0
    );
    await page.getByRole('button', { name: 'Generate timeline' }).click();
    await expect(scriptModal.getByRole('alert')).toHaveCount(1);
    await expect(scriptEditor).toHaveValue('wow');

    await scriptEditor.fill(`
while (true) {}
`);
    await page.getByRole('button', { name: 'Generate timeline' }).click();
    await expect(
      page.getByRole('button', { name: 'Generating...' })
    ).toBeDisabled();
    await expect(
      scriptModal.getByText(
        'Script error: Script timed out. Check for infinite loops or expensive work.'
      )
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Script Mode (Trace Recorder)')).toBeHidden();
    await expect(graphCanvas(page)).toBeVisible();

    expect(errors).toEqual([]);
  });

  test('supports coherent keyframe creation, timing, and keyboard navigation', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.addInitScript(() => {
      window.localStorage.setItem('theme', 'light');
    });
    await page.goto('/');
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'bfs');

    await expect(page.getByTestId('left-sidebar')).toHaveClass(
      /graphstudio-scroll-panel/
    );
    await expect(propertyPanel(page)).toHaveClass(/graphstudio-scroll-panel/);

    const cards = page.getByTestId('timeline-frame-card');
    const frameCounter = page.getByTestId('timeline-frame-counter');
    const timelinePanel = page.getByTestId('timeline-panel');
    const addKeyframeButton = page.getByRole('button', { name: '+ Keyframe' });
    const frameDescription = page.getByLabel('Frame Description');
    const durationInput = page.getByTestId('frame-duration-input');
    await openImportMenu(page);
    await page.getByTestId('project-import-input').setInputFiles({
      name: 'caption-test.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          format: 'graph-viz-project',
          version: 1,
          graph: GRAPH_PRESETS.bfs.graph,
          timeline: { steps: legacyCaptionSteps },
          settings: {
            captionOverlay: { enabled: false, size: 'medium', fontSize: 12 },
          },
        })
      ),
    });
    const captionToggle = page.getByLabel('Show caption');
    const captionStyleSelect = page.getByLabel('Caption Style');
    const captionSizeControl = page.getByLabel('Caption Size', {
      exact: true,
    });
    const captionFontSizeInput = page.getByLabel('Caption Font Size');
    const initialFrameCount = await cards.count();
    expect(initialFrameCount).toBeGreaterThan(1);

    await cards.first().click();
    const frameOneLabel = cards.first().getByText('Frame 1');
    const selectedFrameOneCardBox = await cards.first().boundingBox();
    const selectedFrameOneLabelBox = await frameOneLabel.boundingBox();
    await expect(
      cards.first().getByTestId('timeline-frame-selected-accent')
    ).toBeVisible();
    await expectSelectedTimelineFrameCardVisual(cards.first());
    await expect(cards.nth(1)).toHaveClass(/focus-visible:ring-1/);
    await expect(cards.nth(1)).not.toHaveClass(/focus-visible:ring-inset/);
    await expect(cards.first()).toHaveCSS('border-left-width', '1px');
    await cards.nth(1).click();
    const deselectedFrameOneCardBox = await cards.first().boundingBox();
    const deselectedFrameOneLabelBox = await frameOneLabel.boundingBox();
    expect(selectedFrameOneCardBox).not.toBeNull();
    expect(deselectedFrameOneCardBox).not.toBeNull();
    expect(selectedFrameOneLabelBox).not.toBeNull();
    expect(deselectedFrameOneLabelBox).not.toBeNull();
    expect(
      Math.abs(selectedFrameOneCardBox.x - deselectedFrameOneCardBox.x)
    ).toBeLessThanOrEqual(0.5);
    expect(
      Math.abs(selectedFrameOneCardBox.width - deselectedFrameOneCardBox.width)
    ).toBeLessThanOrEqual(0.5);
    expect(
      Math.abs(
        selectedFrameOneCardBox.height - deselectedFrameOneCardBox.height
      )
    ).toBeLessThanOrEqual(0.5);
    expect(
      Math.abs(selectedFrameOneLabelBox.x - deselectedFrameOneLabelBox.x)
    ).toBeLessThanOrEqual(0.5);
    await expect(
      cards.first().getByTestId('timeline-frame-selected-accent')
    ).toHaveCount(0);
    await expect(
      cards.nth(1).getByTestId('timeline-frame-selected-accent')
    ).toBeVisible();

    await cards.nth(1).click();
    await cards.nth(1).press('ArrowRight');
    await expect(cards.nth(2)).toHaveAttribute('data-current', 'true');
    await expect(cards.nth(2)).toBeFocused();
    await expect(cards.nth(1)).toHaveAttribute('data-current', 'false');
    await expect(
      page.locator('[data-testid="timeline-frame-card"][data-current="true"]')
    ).toHaveCount(1);
    await expect(
      page.getByTestId('timeline-frame-selected-accent')
    ).toHaveCount(1);
    await expect(
      cards.nth(1).getByTestId('timeline-frame-selected-accent')
    ).toHaveCount(0);
    await expect(
      cards.nth(2).getByTestId('timeline-frame-selected-accent')
    ).toBeVisible();
    await expectSelectedTimelineFrameCardVisual(cards.nth(2), true);

    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expectSelectedTimelineFrameCardVisual(cards.nth(2));
    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(page.locator('html')).not.toHaveClass(/dark/);

    await cards.last().click();
    await expect(cards.last()).toHaveAttribute('data-current', 'true');
    await expect(frameCounter).toHaveText(
      `${initialFrameCount} / ${initialFrameCount}`
    );

    await page.getByRole('button', { name: '+ Keyframe' }).click();
    await expect(cards).toHaveCount(initialFrameCount + 1);
    await expect(cards.last()).toHaveAttribute('data-current', 'true');
    await expect(frameCounter).toHaveText(
      `${initialFrameCount + 1} / ${initialFrameCount + 1}`
    );
    await expect(frameDescription).toHaveValue('');
    await expect(durationInput).toHaveValue(
      String(GRAPH_PRESETS.bfs.steps.at(-1).durationMs)
    );
    await expect(durationInput).toHaveAttribute('type', 'text');
    await expect(durationInput).toHaveAttribute('inputmode', 'numeric');

    await durationInput.click({ clickCount: 3 });
    await durationInput.type('60');
    await durationInput.press('Enter');
    await expect(durationInput).toHaveValue('80');
    await expect(cards.last().getByText('80 ms')).toBeVisible();

    await durationInput.click({ clickCount: 3 });
    await durationInput.press('Backspace');
    await expect(durationInput).toHaveValue('');
    await durationInput.type('1200');
    await durationInput.press('Tab');
    await expect(durationInput).toHaveValue('1200');
    await expect(cards.last().getByText('1200 ms')).toBeVisible();

    await frameDescription.fill('Next BFS state');
    await page.getByRole('button', { name: '+ Keyframe' }).click();
    await expect(cards).toHaveCount(initialFrameCount + 2);
    await expect(cards.last()).toHaveAttribute('data-current', 'true');
    await expect(frameCounter).toHaveText(
      `${initialFrameCount + 2} / ${initialFrameCount + 2}`
    );
    await expect(frameDescription).toHaveValue('');
    await expect(durationInput).toHaveValue('1200');
    await expect(
      cards.nth(initialFrameCount).getByText('Next BFS state')
    ).toBeVisible();

    await frameDescription.fill('Second BFS state');
    await page.getByRole('button', { name: 'Duplicate' }).click();
    await expect(cards).toHaveCount(initialFrameCount + 3);
    await expect(cards.last()).toHaveAttribute('data-current', 'true');
    await expect(frameDescription).toHaveValue('Second BFS state');
    await expect(durationInput).toHaveValue('1200');

    await page.getByTitle('Move keyframe left').click();
    await expect(cards.nth(initialFrameCount + 1)).toHaveAttribute(
      'data-current',
      'true'
    );
    await page.getByTitle('Move keyframe right').click();
    await expect(cards.last()).toHaveAttribute('data-current', 'true');

    await cards.last().focus();
    await cards.last().press('ArrowLeft');
    await expect(cards.nth(initialFrameCount + 1)).toHaveAttribute(
      'data-current',
      'true'
    );

    await timelinePanel.focus();
    await timelinePanel.press('ArrowRight');
    await expect(cards.last()).toHaveAttribute('data-current', 'true');

    await graphCanvas(page).focus();
    await graphCanvas(page).press('ArrowLeft');
    await expect(cards.nth(initialFrameCount + 1)).toHaveAttribute(
      'data-current',
      'true'
    );

    const frameBeforeInputArrows = await frameCounter.textContent();
    await frameDescription.focus();
    await frameDescription.press('ArrowRight');
    await frameDescription.press('ArrowLeft');
    await expect(frameCounter).toHaveText(frameBeforeInputArrows);
    await durationInput.focus();
    await durationInput.press('ArrowRight');
    await durationInput.press('ArrowLeft');
    await expect(frameCounter).toHaveText(frameBeforeInputArrows);

    const descriptionRow = page.getByTestId('frame-description-row');
    const detailControls = page.getByTestId('frame-detail-controls');
    const descriptionLabel = descriptionRow.getByText('Description', {
      exact: true,
    });
    const durationLabel = detailControls.getByText('Duration', {
      exact: true,
    });
    await expect(descriptionLabel).toBeVisible();
    await expect(durationLabel).toBeVisible();
    await expect(
      detailControls.getByText('Timing', { exact: true })
    ).toHaveCount(0);
    await expect(
      detailControls.getByText('Caption', { exact: true })
    ).toBeVisible();
    await expect(frameDescription).toBeVisible();
    await expect(durationInput).toBeVisible();
    await expect(captionToggle).toBeVisible();
    await expect(captionStyleSelect).toBeVisible();
    await expect(captionSizeControl).toHaveCount(0);
    await expect(captionFontSizeInput).toBeVisible();
    await expect(captionFontSizeInput).toHaveAttribute('inputmode', 'numeric');
    await expect(durationInput).toHaveClass(/text-center/);
    await expect(durationInput).toHaveClass(/leading-8/);
    await expect(captionStyleSelect.locator('xpath=..')).toHaveClass(
      /w-\[128px\]/
    );
    expect((await captionStyleSelect.boundingBox())?.width).toBeLessThan(144);
    expect((await captionFontSizeInput.boundingBox())?.width).toBeLessThan(68);
    await expect(descriptionRow.getByText(/Frame \d+ \/ \d+/)).toHaveCount(0);
    await expect(frameCounter).toHaveText(
      `${initialFrameCount + 2} / ${initialFrameCount + 3}`
    );
    const descriptionBox = await descriptionRow.boundingBox();
    const detailControlsBox = await detailControls.boundingBox();
    const descriptionLabelBox = await descriptionLabel.boundingBox();
    const durationLabelBox = await durationLabel.boundingBox();
    const frameDescriptionBox = await frameDescription.boundingBox();
    const durationInputBox = await durationInput.boundingBox();
    const timelineBox = await timelinePanel.boundingBox();
    const canvasLayoutBox = await graphCanvas(page).boundingBox();
    const addKeyframeButtonBox = await addKeyframeButton.boundingBox();
    const visibleFrameBox = await cards.first().boundingBox();
    expect(descriptionBox).not.toBeNull();
    expect(detailControlsBox).not.toBeNull();
    expect(descriptionLabelBox).not.toBeNull();
    expect(durationLabelBox).not.toBeNull();
    expect(frameDescriptionBox).not.toBeNull();
    expect(durationInputBox).not.toBeNull();
    expect(timelineBox).not.toBeNull();
    expect(canvasLayoutBox).not.toBeNull();
    expect(addKeyframeButtonBox).not.toBeNull();
    expect(visibleFrameBox).not.toBeNull();
    expect(
      Math.abs(durationLabelBox.x - descriptionLabelBox.x)
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(durationInputBox.x - frameDescriptionBox.x)
    ).toBeLessThanOrEqual(1);

    const expectBoxInsideTimeline = box => {
      expect(box).not.toBeNull();
      expect(box.x).toBeGreaterThanOrEqual(timelineBox.x - 1);
      expect(box.y).toBeGreaterThanOrEqual(timelineBox.y - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(
        timelineBox.x + timelineBox.width + 1
      );
      expect(box.y + box.height).toBeLessThanOrEqual(
        timelineBox.y + timelineBox.height + 1
      );
    };

    expectBoxInsideTimeline(descriptionBox);
    expectBoxInsideTimeline(detailControlsBox);
    for (const controlBox of await Promise.all([
      frameDescription.boundingBox(),
      durationInput.boundingBox(),
      captionToggle.boundingBox(),
      captionStyleSelect.boundingBox(),
      captionFontSizeInput.boundingBox(),
    ])) {
      expectBoxInsideTimeline(controlBox);
    }

    expect(descriptionBox.y + descriptionBox.height).toBeLessThanOrEqual(
      timelineBox.y + timelineBox.height
    );
    expect(canvasLayoutBox.y + canvasLayoutBox.height).toBeLessThanOrEqual(
      timelineBox.y
    );
    expect(addKeyframeButtonBox.x).toBeGreaterThanOrEqual(
      canvasLayoutBox.x + canvasLayoutBox.width + 2
    );
    expect(addKeyframeButtonBox.x).toBeLessThanOrEqual(
      canvasLayoutBox.x + canvasLayoutBox.width + 16
    );
    expect(canvasLayoutBox.height).toBeGreaterThan(timelineBox.height);
    expect(descriptionBox.height).toBeLessThan(timelineBox.height / 2);
    expect(visibleFrameBox.y).toBeGreaterThanOrEqual(timelineBox.y);
    expect(visibleFrameBox.y + visibleFrameBox.height).toBeLessThanOrEqual(
      timelineBox.y + timelineBox.height
    );

    await cards.first().click();
    await graphCanvas(page).focus();
    await graphCanvas(page).press('ArrowLeft');
    await expect(cards.first()).toHaveAttribute('data-current', 'true');
    await expectSelectedTimelineFrameCardVisual(cards.first());
    await expect(cards.first()).toHaveClass(/focus-visible:ring-1/);
    await expect(cards.first()).not.toHaveClass(/focus-visible:ring-2/);
    await page.getByRole('button', { name: 'Play timeline' }).click();
    await expect
      .poll(async () => frameCounter.textContent(), { timeout: 3000 })
      .not.toBe(`1 / ${initialFrameCount + 3}`);
    await page.getByRole('button', { name: 'Pause timeline' }).click();
    await cards.last().click();
    await page.getByRole('button', { name: 'Play timeline' }).click();
    await expect(
      page.getByRole('button', { name: 'Pause timeline' })
    ).toBeVisible();
    await expect
      .poll(
        async () =>
          page.getByRole('button', { name: 'Play timeline' }).isVisible(),
        { timeout: 4000 }
      )
      .toBe(true);
    await expect(page.getByText('Playback complete')).toHaveCount(0);

    await openExportMenu(page);
    await expectExportPreview(page);
    const download = await expectDownloadFrom({
      page,
      locator: page.getByTestId('project-export-button'),
      filenamePattern: /\.graphviz\.json$/,
    });
    const project = await readJsonDownload(download);
    const sourceStep = project.timeline.steps[initialFrameCount - 1];
    const addedStep = project.timeline.steps[initialFrameCount];
    const secondAddedStep = project.timeline.steps[initialFrameCount + 1];
    const duplicatedStep = project.timeline.steps[initialFrameCount + 2];

    expect(addedStep.nodeOverrides).toEqual(sourceStep.nodeOverrides);
    expect(addedStep.edgeOverrides).toEqual(sourceStep.edgeOverrides);
    expect(addedStep.description).toBe('Next BFS state');
    expect(addedStep.durationMs).toBe(1200);
    expect(secondAddedStep.nodeOverrides).toEqual(addedStep.nodeOverrides);
    expect(secondAddedStep.edgeOverrides).toEqual(addedStep.edgeOverrides);
    expect(secondAddedStep.description).toBe('Second BFS state');
    expect(secondAddedStep.durationMs).toBe(1200);
    expect(duplicatedStep.id).not.toBe(secondAddedStep.id);
    expect({ ...duplicatedStep, id: undefined }).toEqual({
      ...secondAddedStep,
      id: undefined,
    });
    await closeExportMenu(page);

    expect(errors).toEqual([]);
  });

  test('keeps navigation and playback out of undo history', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'bfs');

    const cards = page.getByTestId('timeline-frame-card');
    const frameCounter = page.getByTestId('timeline-frame-counter');
    await expect(cards).toHaveCount(GRAPH_PRESETS.bfs.steps.length);
    await cards.nth(1).click();

    const nodeLabel = graphCanvas(page).locator('[data-node-label-id="0"]');
    const nodeCircle = nodeLabel.locator('xpath=..').locator('circle').first();
    await nodeCircle.click();
    const stateInput = propertyPanel(page).getByLabel('Node visual state');
    const originalState = await stateInput.inputValue();
    const originalFill = await nodeCircle.getAttribute('fill');
    const changedState = await stateInput
      .locator('option')
      .evaluateAll(
        (options, current) =>
          options.find(option => option.value && option.value !== current)
            ?.value,
        originalState
      );
    await stateInput.selectOption(changedState);
    await expect(stateInput).toHaveValue(changedState);
    const changedFill = await nodeCircle.getAttribute('fill');
    expect(changedFill).not.toBe(originalFill);
    const undoButton = leftSidebar(page).getByRole('button', { name: 'Undo' });
    const redoButton = leftSidebar(page).getByRole('button', { name: 'Redo' });
    await expect(undoButton).toBeEnabled();
    await expect(redoButton).toBeDisabled();

    for (let index = 0; index < 20; index += 1) {
      await cards.nth(index % 4).click();
    }

    await cards.first().click();
    const initialCounter = await frameCounter.textContent();
    await page.getByRole('button', { name: 'Play timeline' }).click();
    await expect(
      page.getByRole('button', { name: 'Pause timeline' })
    ).toBeVisible();
    await expect
      .poll(() => frameCounter.textContent(), { timeout: 3000 })
      .not.toBe(initialCounter);
    await page.getByRole('button', { name: 'Pause timeline' }).click();

    await cards.nth(1).click();
    await expect(stateInput).toHaveValue(changedState);
    await undoButton.click();

    await expect(page.getByText('Undid last action')).toBeVisible();
    await expect(stateInput).toHaveValue(originalState);
    await expect(nodeCircle).toHaveAttribute('fill', originalFill);
    await expect(redoButton).toBeEnabled();
    await redoButton.click();
    await expect(page.getByText('Redid last action')).toBeVisible();
    await expect(stateInput).toHaveValue(changedState);
    await expect(nodeCircle).toHaveAttribute('fill', changedFill);
    await page.keyboard.press('Control+z');
    await expect(stateInput).toHaveValue(originalState);

    await cards.last().click();
    await page.getByRole('button', { name: '+ Keyframe' }).click();
    await expect(cards).toHaveCount(GRAPH_PRESETS.bfs.steps.length + 1);
    await expect(frameCounter).toHaveText(
      `${GRAPH_PRESETS.bfs.steps.length + 1} / ${GRAPH_PRESETS.bfs.steps.length + 1}`
    );
    await page.keyboard.press('Control+z');
    await expect(cards).toHaveCount(GRAPH_PRESETS.bfs.steps.length);
    await expect(frameCounter).toHaveText(
      `${GRAPH_PRESETS.bfs.steps.length} / ${GRAPH_PRESETS.bfs.steps.length}`
    );
    await expect(
      page.locator('[data-testid="timeline-frame-card"][data-current="true"]')
    ).toHaveCount(1);

    const showGrid = page.getByRole('checkbox', { name: 'Show Grid' });
    const snapToGrid = page.getByRole('checkbox', { name: 'Snap to Grid' });
    await showGrid.check();
    await snapToGrid.check();
    await expect(showGrid).toBeChecked();
    await expect(snapToGrid).toBeChecked();
    await showGrid.uncheck();
    await expect(showGrid).not.toBeChecked();
    await expect(snapToGrid).not.toBeChecked();
    await page.keyboard.press('Control+z');
    await expect(showGrid).toBeChecked();
    await expect(snapToGrid).toBeChecked();
    expect(errors).toEqual([]);
  });

  test('keeps the active frame visible in long timelines', async ({ page }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await choosePreset(page, 'bfs');
    const cards = page.getByTestId('timeline-frame-card');
    const scroller = page.getByTestId('timeline-frame-scroller');

    for (let index = 0; index < 12; index += 1) {
      await page.getByRole('button', { name: 'Duplicate' }).click();
    }
    await expect(cards).toHaveCount(GRAPH_PRESETS.bfs.steps.length + 12);
    await scroller.evaluate(element => {
      element.scrollLeft = 0;
    });
    await cards.last().evaluate(element => element.click());
    await expect(cards.last()).toHaveAttribute('data-current', 'true');
    await expect
      .poll(async () => {
        const scrollerBox = await scroller.boundingBox();
        const cardBox = await cards.last().boundingBox();
        return Boolean(
          scrollerBox &&
          cardBox &&
          cardBox.x >= scrollerBox.x &&
          cardBox.x + cardBox.width <= scrollerBox.x + scrollerBox.width
        );
      })
      .toBe(true);
    expect(
      await scroller.evaluate(element => element.scrollLeft)
    ).toBeGreaterThan(0);

    await cards.first().evaluate(element => element.click());
    await expect(cards.first()).toHaveAttribute('data-current', 'true');
    await expect
      .poll(() => scroller.evaluate(element => element.scrollLeft))
      .toBeLessThanOrEqual(4);
    expect(errors).toEqual([]);
  });

  test('treats one snapped node drag as one undoable action', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await expect(
      page.getByRole('checkbox', { name: 'Snap to Grid' })
    ).toBeChecked();

    const undoButton = leftSidebar(page).getByRole('button', { name: 'Undo' });
    const redoButton = leftSidebar(page).getByRole('button', { name: 'Redo' });
    await expect(undoButton).toContainText('←');
    await expect(redoButton).toContainText('→');
    await expect(undoButton).toBeDisabled();
    await expect(redoButton).toBeDisabled();

    const beforeDrag = await getNodePositionSnapshot(page);
    await dragFirstGraphNode(page);
    await expect
      .poll(async () => JSON.stringify(await getNodePositionSnapshot(page)))
      .not.toBe(JSON.stringify(beforeDrag));
    const afterDrag = await getNodePositionSnapshot(page);

    await expect(undoButton).toBeEnabled();
    await expect(redoButton).toBeDisabled();
    await undoButton.click();
    await expect
      .poll(async () => JSON.stringify(await getNodePositionSnapshot(page)))
      .toBe(JSON.stringify(beforeDrag));
    await expect(undoButton).toBeDisabled();
    await expect(redoButton).toBeEnabled();

    await redoButton.click();
    await expect
      .poll(async () => JSON.stringify(await getNodePositionSnapshot(page)))
      .toBe(JSON.stringify(afterDrag));
    await expect(undoButton).toBeEnabled();
    await expect(redoButton).toBeDisabled();

    expect(errors).toEqual([]);
  });

  test('preserves selected-node spacing during snapped group drags', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    const nodes = graphNodeCircles(page);
    await nodes.nth(0).click();
    await nodes.nth(1).click({ modifiers: ['Shift'] });

    const before = await getNodePositionSnapshot(page);
    const beforeDelta = {
      x: before[1].x - before[0].x,
      y: before[1].y - before[0].y,
    };
    const firstNodeBox = await getRequiredBox(nodes.nth(0));
    await page.mouse.move(
      firstNodeBox.x + firstNodeBox.width / 2,
      firstNodeBox.y + firstNodeBox.height / 2
    );
    await page.mouse.down();
    await page.mouse.move(
      firstNodeBox.x + firstNodeBox.width / 2 + 70,
      firstNodeBox.y + firstNodeBox.height / 2 + 45,
      { steps: 6 }
    );
    await page.mouse.up();

    const after = await getNodePositionSnapshot(page);
    expect(after[0]).not.toEqual(before[0]);
    expect(after[1]).not.toEqual(before[1]);
    expect(after[1].x - after[0].x).toBeCloseTo(beforeDelta.x, 8);
    expect(after[1].y - after[0].y).toBeCloseTo(beforeDelta.y, 8);
    expect(errors).toEqual([]);
  });

  test('stops playback before timeline mutations and invalidates old ticks', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'bfs');

    const cards = page.getByTestId('timeline-frame-card');
    const frameCounter = page.getByTestId('timeline-frame-counter');
    const durationInput = page.getByTestId('frame-duration-input');
    const playButton = page.getByRole('button', { name: 'Play timeline' });
    const pauseButton = page.getByRole('button', { name: 'Pause timeline' });
    const setLongDuration = async () => {
      await durationInput.fill('1200');
      await durationInput.press('Enter');
      await expect(durationInput).toHaveValue('1200');
    };
    const startPlayback = async () => {
      await playButton.click();
      await expect(pauseButton).toBeVisible();
    };

    const initialCount = await cards.count();
    await cards.nth(1).click();
    await setLongDuration();
    await startPlayback();
    await page.getByRole('button', { name: 'Delete' }).click();
    await expect(playButton).toBeVisible();
    await expect(cards).toHaveCount(initialCount - 1);

    await setLongDuration();
    await startPlayback();
    await page.getByRole('button', { name: '+ Keyframe' }).click();
    await expect(playButton).toBeVisible();
    await expect(cards).toHaveCount(initialCount);

    await setLongDuration();
    await startPlayback();
    await page.getByRole('button', { name: 'Duplicate' }).click();
    await expect(playButton).toBeVisible();
    await expect(cards).toHaveCount(initialCount + 1);

    await setLongDuration();
    await startPlayback();
    await page.getByTitle('Move keyframe left').click();
    await expect(playButton).toBeVisible();

    await setLongDuration();
    await startPlayback();
    await durationInput.fill('900');
    await durationInput.press('Enter');
    await expect(playButton).toBeVisible();
    await expect(durationInput).toHaveValue('900');
    const counterAfterMutations = await frameCounter.textContent();

    await page.waitForTimeout(1300);
    await expect(frameCounter).toHaveText(counterAfterMutations);
    await expect(
      page.locator('[data-testid="timeline-frame-card"][data-current="true"]')
    ).toHaveCount(1);
    const [current, total] = (await frameCounter.textContent())
      .split('/')
      .map(value => Number(value.trim()));
    expect(current).toBeGreaterThanOrEqual(1);
    expect(current).toBeLessThanOrEqual(total);

    await setLongDuration();
    await startPlayback();
    await choosePreset(page, 'dfs');
    await expect(playButton).toBeVisible();
    await page.waitForTimeout(1300);
    await expect(
      page.locator('[data-testid="timeline-frame-card"][data-current="true"]')
    ).toHaveCount(1);
    expect(errors).toEqual([]);
  });

  test('renders, moves, exports, and persists frame captions', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.addInitScript(() => {
      window.localStorage.setItem('theme', 'light');
    });
    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'bfs');

    await openImportMenu(page);
    await page.getByTestId('project-import-input').setInputFiles({
      name: 'caption-test.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          format: 'graph-viz-project',
          version: 1,
          graph: GRAPH_PRESETS.bfs.graph,
          timeline: { steps: legacyCaptionSteps },
          settings: {
            captionOverlay: { enabled: false, size: 'medium', fontSize: 12 },
          },
        })
      ),
    });
    const captionToggle = page.getByLabel('Show caption');
    const captionStyleSelect = page.getByLabel('Caption Style');
    const captionSizeControl = page.getByLabel('Caption Size', {
      exact: true,
    });
    const captionFontSizeInput = page.getByLabel('Caption Font Size');
    const caption = page.getByTestId('frame-caption-overlay');
    const frameDescription = page.getByLabel('Frame Description');
    const frameCards = page.getByTestId('timeline-frame-card');

    await expect(captionToggle).not.toBeChecked();
    await expect(captionStyleSelect).toHaveValue('subtle');
    await expect(captionSizeControl).toHaveCount(0);
    await expect(captionFontSizeInput).toHaveValue('12');
    await expect(caption).toHaveCount(0);

    await captionToggle.check();
    await expect(caption).toBeVisible();
    await expect(caption).toContainText('BFS · Queue: A');
    await expect(caption).toHaveAttribute('data-caption-overlay', 'true');
    await expect(caption).toHaveAttribute('data-caption-style', 'subtle');
    await expect(caption).toHaveAttribute('data-caption-size', 'medium');
    await expect(caption).toHaveAttribute('data-caption-font-size', '12');
    await expect(caption.locator('rect')).toHaveAttribute('fill-opacity', '0');
    await expect(caption.locator('rect')).toHaveAttribute('stroke', 'none');
    await expect(caption.locator('text')).toHaveAttribute('stroke', '#FFFFFF');

    await frameCards.nth(1).click();
    await expect(captionToggle).not.toBeChecked();
    await expect(caption).toHaveCount(0);
    await captionToggle.check();
    await expect(caption).toContainText('Visit A · Queue: empty');
    await frameCards.first().click();
    await expect(captionToggle).toBeChecked();
    await expect(caption).toContainText('BFS · Queue: A');
    await captionToggle.uncheck();
    await expect(caption).toHaveCount(0);
    await frameCards.nth(1).click();
    await expect(captionToggle).toBeChecked();
    await expect(caption).toContainText('Visit A · Queue: empty');

    await page.getByRole('button', { name: '+ Keyframe' }).click();
    await expect(captionToggle).toBeChecked();
    await frameDescription.fill('Inherited caption visibility');
    await expect(caption).toContainText('Inherited caption visibility');
    await page.getByRole('button', { name: 'Duplicate' }).click();
    await expect(captionToggle).toBeChecked();
    await expect(caption).toContainText('Inherited caption visibility');
    await frameCards.nth(1).click();
    await expect(caption).toContainText('Visit A · Queue: empty');

    const captionBoxBeforeGraphControls = await caption.boundingBox();
    const captionFontSizeBeforeGraphControls = await caption
      .locator('text')
      .getAttribute('font-size');
    expect(captionBoxBeforeGraphControls).not.toBeNull();
    await page.getByRole('button', { name: 'Zoom In' }).click();
    await setRangeValue(page, 'Node size', 36);
    await setRangeValue(page, 'Edge width', 5);
    const captionBoxAfterGraphControls = await caption.boundingBox();
    expect(captionBoxAfterGraphControls).not.toBeNull();
    expect(captionBoxAfterGraphControls.x).toBeCloseTo(
      captionBoxBeforeGraphControls.x,
      0
    );
    expect(captionBoxAfterGraphControls.y).toBeCloseTo(
      captionBoxBeforeGraphControls.y,
      0
    );
    expect(captionBoxAfterGraphControls.width).toBeCloseTo(
      captionBoxBeforeGraphControls.width,
      0
    );
    expect(captionBoxAfterGraphControls.height).toBeCloseTo(
      captionBoxBeforeGraphControls.height,
      0
    );
    await expect(caption.locator('text')).toHaveAttribute(
      'font-size',
      captionFontSizeBeforeGraphControls
    );

    for (const style of ['subtle', 'light', 'dark', 'plain']) {
      await captionStyleSelect.selectOption(style);
      await expect(caption).toBeVisible();
      await expect(caption).toHaveAttribute('data-caption-style', style);
    }

    await commitInputValue(captionFontSizeInput, 22);
    await expect(caption).toHaveAttribute('data-caption-font-size', '22');
    await expect(caption.locator('text')).toHaveAttribute('font-size', '22');

    await captionStyleSelect.selectOption('dark');
    await frameCards.nth(3).click();
    await expect(caption.locator('tspan').first()).toContainText(
      'Inherited caption'
    );
    await expect(caption.locator('tspan').last()).toContainText('visibility');

    const longCaption =
      'This longer teaching annotation explains why the active frontier expands before the visited set settles, and it should wrap into multiple SVG text lines without leaving the canvas. It keeps going long enough to prove the caption clamps cleanly instead of turning into a large text block that dominates the graph.';
    await frameDescription.fill(longCaption);
    await expect(caption.locator('tspan').first()).toContainText(
      'This longer teaching'
    );
    await expect(caption.locator('tspan').nth(1)).toContainText(
      'annotation explains why'
    );
    await expect(caption).toHaveAttribute('data-caption-line-count', '3');
    await expect(caption).toHaveAttribute('data-caption-truncated', 'true');
    await expect(caption).toHaveAttribute('data-caption-font-size', '22');
    await expect.poll(() => caption.locator('tspan').count()).toBe(3);
    expect(
      (await caption.locator('tspan').last().textContent()).trim()
    ).toMatch(/\.\.\.$/);
    expect(
      await caption.evaluate(element => {
        const captionBounds = element.getBoundingClientRect();
        const canvasBounds = element.ownerSVGElement.getBoundingClientRect();
        return (
          captionBounds.left >= canvasBounds.left - 1 &&
          captionBounds.top >= canvasBounds.top - 1 &&
          captionBounds.right <= canvasBounds.right + 1 &&
          captionBounds.bottom <= canvasBounds.bottom + 1
        );
      })
    ).toBe(true);

    const unbrokenCaption = 'ALGORITHMICFRONTIER'.repeat(24);
    await frameDescription.fill(unbrokenCaption);
    await expect(caption).toHaveAttribute('data-caption-line-count', '3');
    await expect(caption).toHaveAttribute('data-caption-truncated', 'true');
    await expect.poll(() => caption.locator('tspan').count()).toBe(3);
    expect(
      await caption.evaluate(element => {
        const captionBounds = element.getBoundingClientRect();
        const canvasBounds = element.ownerSVGElement.getBoundingClientRect();
        return (
          captionBounds.left >= canvasBounds.left - 1 &&
          captionBounds.top >= canvasBounds.top - 1 &&
          captionBounds.right <= canvasBounds.right + 1 &&
          captionBounds.bottom <= canvasBounds.bottom + 1
        );
      })
    ).toBe(true);

    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(caption).toHaveAttribute('data-caption-theme', 'dark');
    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(caption).toHaveAttribute('data-caption-theme', 'light');

    await frameDescription.fill('Explain the active frontier');
    await expect(caption).toContainText('Explain the active');
    await expect(caption).toContainText('frontier');

    const outwardCaptionBox = await caption.boundingBox();
    const captionCanvasBox = await graphCanvas(page).boundingBox();
    expect(outwardCaptionBox).not.toBeNull();
    expect(captionCanvasBox).not.toBeNull();
    expect(Number(await caption.getAttribute('data-caption-position-x'))).toBe(
      0
    );
    expect(Number(await caption.getAttribute('data-caption-position-y'))).toBe(
      1
    );
    await page.mouse.move(
      outwardCaptionBox.x + outwardCaptionBox.width / 2,
      outwardCaptionBox.y + outwardCaptionBox.height / 2
    );
    await page.mouse.down();
    await page.mouse.move(
      captionCanvasBox.x + 2,
      captionCanvasBox.y + captionCanvasBox.height - 2,
      { steps: 8 }
    );
    await page.mouse.up();
    await expect
      .poll(() =>
        caption.evaluate(element => window.getComputedStyle(element).cursor)
      )
      .toBe('grab');
    expect(Number(await caption.getAttribute('data-caption-position-x'))).toBe(
      0
    );
    expect(Number(await caption.getAttribute('data-caption-position-y'))).toBe(
      1
    );

    const draggedPosition = await dragCaption(page);
    expect(draggedPosition.x).toBeGreaterThan(0);
    expect(draggedPosition.y).toBeLessThan(1);
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      ''
    );
    expect(
      await caption.evaluate(element => getComputedStyle(element).userSelect)
    ).toBe('none');

    await frameCards.nth(1).click();
    await expect(caption).toContainText('Visit A · Queue: empty');
    expect(
      Number(await caption.getAttribute('data-caption-position-x'))
    ).toBeCloseTo(draggedPosition.x, 5);
    expect(
      Number(await caption.getAttribute('data-caption-position-y'))
    ).toBeCloseTo(draggedPosition.y, 5);

    const exportMenu = await openExportMenu(page);
    await exportMenu.getByLabel('Image Framing').selectOption('fit');
    await expect(
      exportMenu.getByTestId('export-preview-panel')
    ).toHaveAttribute('data-preview-framing', 'fit');
    const previewImage = await expectExportPreview(page);
    await expect
      .poll(() =>
        previewImage.evaluate(async image => (await fetch(image.src)).text())
      )
      .toContain('Visit A · Queue: empty');
    const previewSvgText = await previewImage.evaluate(async image =>
      (await fetch(image.src)).text()
    );
    expect(previewSvgText).not.toContain('data-testid="frame-caption-overlay"');
    expect(previewSvgText).toContain('data-caption-overlay="true"');
    expect(previewSvgText).toContain('data-caption-style="dark"');
    expect(previewSvgText).toContain('data-caption-size="medium"');
    expect(previewSvgText).toContain('data-caption-font-size="22"');
    expect(previewSvgText).toContain('font-size="22"');

    const svgDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const svgPath = await svgDownload.path();
    expect(svgPath).not.toBeNull();
    const svgText = await fs.readFile(svgPath, 'utf8');
    expect(svgText).not.toContain('data-testid="frame-caption-overlay"');
    expect(svgText).toContain('data-caption-overlay="true"');
    expect(svgText).toContain('data-caption-style="dark"');
    expect(svgText).toContain('data-caption-size="medium"');
    expect(svgText).toContain('data-caption-font-size="22"');
    expect(svgText).toContain('font-size="22"');
    expect(svgText).toContain('Visit A · Queue: empty');

    const projectDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('project-export-button'),
      filenamePattern: /\.graphviz\.json$/,
    });
    const projectPath = await projectDownload.path();
    expect(projectPath).not.toBeNull();
    const project = await readJsonDownload(projectDownload);
    expect(project.settings.captionOverlay.enabled).toBe(false);
    expect(project.settings.captionOverlay.style).toBe('dark');
    expect(project.settings.captionOverlay.size).toBe('medium');
    expect(project.settings.captionOverlay.fontSize).toBe(22);
    expect(project.timeline.steps[0].captionVisible).toBe(false);
    expect(project.timeline.steps[1].captionVisible).toBe(true);
    expect(project.timeline.steps[2].captionVisible).toBe(true);
    expect(project.timeline.steps[3].captionVisible).toBe(true);
    expect(project.settings.captionOverlay.position.x).toBeCloseTo(
      draggedPosition.x,
      5
    );
    expect(project.settings.captionOverlay.position.y).toBeCloseTo(
      draggedPosition.y,
      5
    );
    await closeExportMenu(page);

    await frameDescription.fill('');
    await expect(caption).toHaveCount(0);
    await frameDescription.fill('Restored caption');
    await expect(caption).toContainText('Restored caption');
    await captionToggle.uncheck();
    await expect(caption).toHaveCount(0);

    await openImportMenu(page);
    await page.getByTestId('project-import-input').setInputFiles(projectPath);
    await expect(page.getByText('Project imported')).toBeVisible();
    await expect(captionToggle).toBeChecked();
    await expect(captionStyleSelect).toHaveValue('dark');
    await expect(captionSizeControl).toHaveCount(0);
    await expect(captionFontSizeInput).toHaveValue('22');
    await expect(caption).toContainText('Visit A · Queue: empty');
    await expect(caption).toHaveAttribute('data-caption-style', 'dark');
    await expect(caption).toHaveAttribute('data-caption-size', 'medium');
    await expect(caption).toHaveAttribute('data-caption-font-size', '22');
    expect(
      Number(await caption.getAttribute('data-caption-position-x'))
    ).toBeCloseTo(draggedPosition.x, 5);
    expect(
      Number(await caption.getAttribute('data-caption-position-y'))
    ).toBeCloseTo(draggedPosition.y, 5);

    expect(errors).toEqual([]);
  });

  test('updates, exports, and imports explicit graph label font sizes', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'dijkstra');

    const nodeLabelFontSizeInput = page.getByTestId(
      'node-label-font-size-input'
    );
    const edgeLabelFontSizeInput = page.getByTestId(
      'edge-label-font-size-input'
    );
    const firstNodeLabel = graphCanvas(page)
      .locator('text[data-node-label-id]')
      .first();
    const firstEdgeLabel = graphCanvas(page)
      .locator('[data-edge-label-text]')
      .first();

    await expect(nodeLabelFontSizeInput).toBeVisible();
    await expect(edgeLabelFontSizeInput).toBeVisible();
    await expect(firstNodeLabel).toBeVisible();
    await expect(firstEdgeLabel).toBeVisible();
    await expect(nodeLabelFontSizeInput).toHaveValue('24');
    await expect(edgeLabelFontSizeInput).toHaveValue('20');
    await expect(
      propertyPanel(page).getByText('px', { exact: true })
    ).toHaveCount(0);
    for (const control of [
      page.getByLabel('Force strength value'),
      page.getByLabel('Node size value'),
      nodeLabelFontSizeInput,
      page.getByLabel('Edge width value'),
      edgeLabelFontSizeInput,
    ]) {
      const box = await control.boundingBox();
      expect(box).not.toBeNull();
      expect(box.width).toBeLessThanOrEqual(64);
      expect(box.height).toBeLessThanOrEqual(30);
    }

    // Restore automatic sizes before checking their coupling to geometry;
    // teaching presets deliberately use larger explicit text sizes.
    await commitInputValue(nodeLabelFontSizeInput, 18);
    await setRangeValue(page, 'Node size', 40);
    await expect(nodeLabelFontSizeInput).toHaveValue('22');
    await expect(firstNodeLabel).toHaveCSS('font-size', '22px');
    await commitInputValue(nodeLabelFontSizeInput, 24);
    await expect(firstNodeLabel).toHaveCSS('font-size', '24px');
    await setRangeValue(page, 'Node size', 28);
    await expect(nodeLabelFontSizeInput).toHaveValue('24');
    await expect(firstNodeLabel).toHaveCSS('font-size', '24px');

    await commitInputValue(edgeLabelFontSizeInput, 18);
    await setRangeValue(page, 'Edge width', 6);
    await expect(edgeLabelFontSizeInput).toHaveValue('22');
    await expect(firstEdgeLabel).toHaveAttribute('font-size', '22');
    await commitInputValue(edgeLabelFontSizeInput, 21);
    await expect(firstEdgeLabel).toHaveAttribute('font-size', '21');
    await setRangeValue(page, 'Edge width', 3);
    await expect(edgeLabelFontSizeInput).toHaveValue('21');
    await expect(firstEdgeLabel).toHaveAttribute('font-size', '21');

    const exportMenu = await openExportMenu(page);
    const previewSvgText = await getPreviewSvgText(page);
    expect(previewSvgText).toContain('data-node-label-id=');
    expect(previewSvgText).toContain('font-size: 24px');
    expect(previewSvgText).toContain('data-edge-label-text="true"');
    expect(previewSvgText).not.toContain('data-edge-label-halo');
    expect(previewSvgText).not.toContain('data-edge-label-background');
    expect(previewSvgText).toContain('font-size="21"');

    const svgDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const svgPath = await svgDownload.path();
    expect(svgPath).not.toBeNull();
    const svgText = await fs.readFile(svgPath, 'utf8');
    expect(svgText).toContain('font-size: 24px');
    expect(svgText).toContain('font-size="21"');
    expect(svgText).not.toContain('data-edge-label-halo');
    expect(svgText).not.toContain('data-edge-label-background');

    const projectDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('project-export-button'),
      filenamePattern: /\.graphviz\.json$/,
    });
    const projectPath = await projectDownload.path();
    expect(projectPath).not.toBeNull();
    const project = await readJsonDownload(projectDownload);
    expect(project.settings.globalSettings.nodeLabelFontSize).toBe(24);
    expect(project.settings.globalSettings.edgeLabelFontSize).toBe(21);
    await closeExportMenu(page);

    await commitInputValue(nodeLabelFontSizeInput, 13);
    await commitInputValue(edgeLabelFontSizeInput, 12);
    await openImportMenu(page);
    await page.getByTestId('project-import-input').setInputFiles(projectPath);
    await expect(page.getByText('Project imported')).toBeVisible();
    await expect(nodeLabelFontSizeInput).toHaveValue('24');
    await expect(edgeLabelFontSizeInput).toHaveValue('21');
    await expect(firstNodeLabel).toHaveCSS('font-size', '24px');
    await expect(firstEdgeLabel).toHaveAttribute('font-size', '21');

    expect(errors).toEqual([]);
  });

  test('loads Script Mode examples without auto-running them', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    await page.getByRole('button', { name: 'Script Mode' }).click();
    await expect(page.getByText('Script Mode (Trace Recorder)')).toBeVisible();

    const exampleSelect = page.getByLabel('Load script example');
    const editor = page.locator('[data-testid="script-modal"] textarea');

    await expect(exampleSelect).toBeVisible();
    await expect(exampleSelect.locator('option[value=""]')).toHaveText(
      'Load script example...'
    );
    const scriptExamples = [
      ['bfs', /Breadth-first search/],
      ['dfs', /Depth-first search/],
      ['topological-sort', /Topological sort/],
      ['dijkstra', /Dijkstra relaxation/],
      ['kruskal', /Kruskal/],
      ['edge-coloring', /edge coloring/i],
    ];

    await exampleSelect.selectOption(scriptExamples[0][0]);
    await expect(editor).toHaveValue(scriptExamples[0][1]);
    await expect(editor).toHaveValue(/Start BFS/);
    await expect(page.getByText('Script Mode (Trace Recorder)')).toBeVisible();

    for (const [exampleId, expectedText] of scriptExamples) {
      await exampleSelect.selectOption(exampleId);
      await expect(editor).toHaveValue(expectedText);
      await page.getByRole('button', { name: 'Generate timeline' }).click();
      await expect(page.getByText('Script Mode (Trace Recorder)')).toBeHidden();
      await expect(page.getByText(/Script generated \d+ frames/)).toBeVisible();
      await expect(graphCanvas(page)).toBeVisible();
      await expect
        .poll(() => page.getByTestId('timeline-frame-card').count())
        .toBeGreaterThan(1);
      await page.getByTestId('timeline-frame-card').nth(1).click();
      await expect(graphCanvas(page)).toBeVisible();

      if (exampleId !== scriptExamples[scriptExamples.length - 1][0]) {
        await page.getByRole('button', { name: 'Script Mode' }).click();
        await expect(
          page.getByText('Script Mode (Trace Recorder)')
        ).toBeVisible();
      }
    }

    expect(errors).toEqual([]);
  });

  test('loads USACO Guide educational graph presets with timeline descriptions', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await expect(page.getByText('Start', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Load graph preset')).toHaveValue('');
    await expect(
      page.getByLabel('Load graph preset').locator('option[value=""]')
    ).toHaveText('Load preset...');

    const frameDescription = page.getByPlaceholder(
      'Describe what happens on this frame...'
    );
    const frameLabels = page.getByText(/^Frame \d+$/);

    for (const preset of educationalPresets) {
      await choosePreset(page, preset.value);
      await expect(frameDescription).toHaveValue(preset.firstDescription);
      expect(await frameLabels.count()).toBeGreaterThan(1);

      await frameLabels.nth(1).click();
      await expect(frameDescription).toHaveValue(preset.secondDescription);
      await expect(graphCanvas(page)).toBeVisible();

      if (preset.thirdDescription) {
        const targetFrameIndex = preset.value === 'kruskal-mst' ? 5 : 7;
        await frameLabels.nth(targetFrameIndex).click();
        await expect(frameDescription).toHaveValue(preset.thirdDescription);
        await expect(graphCanvas(page)).toBeVisible();
      }
    }

    expect(errors).toEqual([]);
  });

  test('fits every loaded preset once and keeps the viewport stable', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);
    const presetValues = [
      'bfs',
      'dfs',
      'topological-sort',
      'disjoint-set-union',
      'connected-components',
      'kruskal-mst',
      'dijkstra',
      'dijkstra-shortest-paths',
      'multigraph',
    ];

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    for (const presetValue of presetValues) {
      await commitInputValue(page.getByLabel('Zoom percent'), 250);
      const beforePreset = await getCanvasViewSnapshot(page);
      await choosePreset(page, presetValue);
      await expect
        .poll(async () => {
          const bounds = await getRenderedContentViewportBounds(page);
          return Boolean(
            bounds &&
            bounds.left >= 20 &&
            bounds.top >= 20 &&
            bounds.right <= bounds.viewportWidth - 20 &&
            bounds.bottom <= bounds.viewportHeight - 20
          );
        })
        .toBe(true);

      const fittedView = await getCanvasViewSnapshot(page);
      expect(fittedView).not.toEqual(beforePreset);
      expect(Number(fittedView.zoom)).toBeLessThanOrEqual(1);
      await page.waitForTimeout(300);
      const settledView = await getCanvasViewSnapshot(page);
      expect(Number(settledView.x)).toBeCloseTo(Number(fittedView.x), 5);
      expect(Number(settledView.y)).toBeCloseTo(Number(fittedView.y), 5);
      expect(Number(settledView.zoom)).toBeCloseTo(Number(fittedView.zoom), 5);
    }

    await choosePreset(page, 'disjoint-set-union');
    await expect(graphCanvas(page).getByText('Path 1')).toHaveCount(0);
    await expect(graphCanvas(page).getByText('Loop')).toHaveCount(0);
    await expect(graphCanvas(page).getByText('Back to A')).toHaveCount(0);

    expect(errors).toEqual([]);
  });

  test('centers the first preset load exactly like later preset loads', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    const showCaption = page.getByRole('checkbox', { name: 'Show caption' });
    await showCaption.check();
    await expect(page.getByTestId('frame-caption-overlay')).toBeVisible();
    await choosePreset(page, 'bfs');
    await expect(showCaption).toBeChecked();
    await expect(page.getByTestId('frame-caption-overlay')).toBeVisible();
    const firstBfsView = await getCanvasViewSnapshot(page);
    const firstBfsBounds = await getRenderedContentViewportBounds(page);
    expect(firstBfsBounds).not.toBeNull();
    expect(
      firstBfsBounds.left + firstBfsBounds.right - firstBfsBounds.viewportWidth
    ).toBeCloseTo(0, 0);
    expect(
      Math.abs(
        firstBfsBounds.top +
          firstBfsBounds.bottom -
          firstBfsBounds.viewportHeight
      )
    ).toBeLessThanOrEqual(50);
    await page.waitForTimeout(400);
    const settledBfsView = await getCanvasViewSnapshot(page);
    const settledBfsBounds = await getRenderedContentViewportBounds(page);
    expect(settledBfsBounds).not.toBeNull();
    for (const dimension of ['left', 'right', 'top', 'bottom']) {
      expect(Number(settledBfsBounds[dimension])).toBeCloseTo(
        Number(firstBfsBounds[dimension]),
        5
      );
    }
    expect(Number(settledBfsView.x)).toBeCloseTo(Number(firstBfsView.x), 5);
    expect(Number(settledBfsView.y)).toBeCloseTo(Number(firstBfsView.y), 5);
    expect(Number(settledBfsView.zoom)).toBeCloseTo(
      Number(firstBfsView.zoom),
      5
    );

    await choosePreset(page, 'dfs');
    await choosePreset(page, 'bfs');
    const repeatedBfsView = await getCanvasViewSnapshot(page);

    expect(Number(firstBfsView.x)).toBeCloseTo(Number(repeatedBfsView.x), 5);
    expect(Number(firstBfsView.y)).toBeCloseTo(Number(repeatedBfsView.y), 5);
    expect(Number(firstBfsView.zoom)).toBeCloseTo(
      Number(repeatedBfsView.zoom),
      5
    );
    expect(errors).toEqual([]);
  });

  test('centers every preset when it is the first project replacement', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);
    const presetValues = [
      'bfs',
      'dfs',
      'topological-sort',
      'disjoint-set-union',
      'connected-components',
      'kruskal-mst',
      'dijkstra',
      'dijkstra-shortest-paths',
      'multigraph',
    ];

    for (const presetValue of presetValues) {
      await page.goto('/');
      await page.evaluate(() => window.localStorage.clear());
      await page.reload();
      await expect(graphCanvas(page)).toBeVisible();
      await choosePreset(page, presetValue);

      const bounds = await getRenderedContentViewportBounds(page);
      expect(bounds, presetValue).not.toBeNull();
      expect(
        bounds.left + bounds.right - bounds.viewportWidth,
        `${presetValue} horizontal center error`
      ).toBeCloseTo(0, 0);
      expect(
        Math.abs(bounds.top + bounds.bottom - bounds.viewportHeight),
        `${presetValue} vertical reserved-overlay offset`
      ).toBeLessThanOrEqual(50);
    }

    expect(errors).toEqual([]);
  });

  test('loads custom accurate legends for graph presets', async ({ page }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await page.getByRole('checkbox', { name: /^Legend$/ }).check();

    const legendTitle = page.getByTestId('custom-legend-title-input');
    const legendPreview = page.getByTestId('custom-export-legend');

    for (const preset of presetLegends) {
      await choosePreset(page, preset.value);
      await expect(
        page.getByRole('checkbox', { name: /^Legend$/ })
      ).toBeChecked();
      await expandLegendEditor(page);
      await expect(legendTitle).toHaveValue(preset.title);
      await expect(legendPreview).toBeVisible();
      await expect(legendPreview).toHaveAttribute(
        'data-legend-position',
        'top-center'
      );

      for (const entry of preset.entries) {
        await expect(
          legendPreview.getByText(entry, { exact: true })
        ).toBeVisible();
      }
      await closeLegendEditor(page);
    }

    expect(errors).toEqual([]);
  });

  test('keeps semantic states and the smart legend synchronized', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'bfs');
    await page.getByRole('checkbox', { name: /^Legend$/ }).check();
    await expandLegendEditor(page);

    await expect(page.getByTestId('custom-legend-mode-select')).toHaveValue(
      'smart'
    );
    await expect(page.locator('[data-visual-state-id]')).toHaveCount(5);
    const firstStateLabel = page.getByLabel('node state label').first();
    await expect(firstStateLabel).toHaveValue(
      GRAPH_PRESETS.bfs.legend.entries.find(entry => entry.kind === 'node')
        .label
    );
    await firstStateLabel.fill('Current vertex');
    await expect(
      page.getByTestId('custom-export-legend').getByText('Current vertex', {
        exact: true,
      })
    ).toBeVisible();

    await page.getByRole('button', { name: 'Add node state' }).click();
    await expect(page.locator('[data-visual-state-id]')).toHaveCount(6);
    await expect(
      page.getByTestId('custom-export-legend').getByText('New node state', {
        exact: true,
      })
    ).toHaveCount(0);
    await page.getByLabel('Pin New node state in legend').check();
    await expect(
      page.getByTestId('custom-export-legend').getByText('New node state', {
        exact: true,
      })
    ).toBeVisible();

    await closeLegendEditor(page);
    await graphNodeCircles(page).first().click();
    const nodeState = propertyPanel(page).getByLabel('Node visual state');
    await expect(nodeState).toHaveValue('bfs-node-queued');
    await nodeState.selectOption('bfs-node-current');
    await expect(graphNodeCircles(page).first()).toHaveAttribute(
      'fill',
      '#3B82F6'
    );

    expect(errors).toEqual([]);
  });

  test('supports unified editable legend preview and position reset', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    const legendToggle = page.getByRole('checkbox', { name: /^Legend$/ });
    const legendControls = page.getByTestId('custom-legend-controls');
    const legendEditToggle = page.getByTestId('custom-legend-edit-toggle');
    const legendModal = page.getByTestId('custom-legend-modal');
    const legendEditor = page.getByTestId('custom-legend-editor');
    const legendTitle = page.getByTestId('custom-legend-title-input');
    const legendPosition = page.getByTestId('custom-legend-position-select');
    const legendPreview = page.getByTestId('custom-export-legend');

    await expect(page.getByLabel('Show State Legend')).toBeHidden();
    await expect(legendToggle).toBeVisible();
    await expect(legendEditToggle).toBeVisible();
    await expect
      .poll(async () => {
        const [toggleBox, editBox] = await Promise.all([
          legendToggle.boundingBox(),
          legendEditToggle.boundingBox(),
        ]);
        if (!toggleBox || !editBox) return false;
        const centerDelta = Math.abs(
          toggleBox.y + toggleBox.height / 2 - (editBox.y + editBox.height / 2)
        );
        return editBox.height >= 28 && editBox.width >= 42 && centerDelta <= 4;
      })
      .toBe(true);
    await expect(page.getByTestId('custom-legend-summary')).toHaveCount(0);
    await expect(legendControls.locator('select')).toHaveCount(0);
    await expect(legendEditor).toBeHidden();
    await expect(legendToggle).not.toBeChecked();
    await expect(legendPreview).toBeHidden();

    await legendEditToggle.click();
    await expect(legendEditToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(legendModal).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Edit Legend' })
    ).toBeVisible();
    await expect(legendEditor).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(legendEditToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(legendModal).toBeHidden();
    await expect(legendEditor).toBeHidden();
    await legendEditToggle.click();
    await expect(legendModal).toBeVisible();
    await expect(legendEditor).toBeVisible();
    await page.getByTestId('custom-legend-mode-select').selectOption('custom');
    await expect(
      page.getByTestId('custom-legend-entries-header')
    ).not.toHaveClass(/sticky/);

    await page.getByLabel('Enable Legend').check();
    await expect(legendPreview).toBeVisible();
    await expect(legendPreview).toHaveAttribute('data-legend-theme', 'light');
    for (const text of [
      'Nodes',
      'Default node',
      'Active node',
      'Visited node',
      'Queued node',
      'Edges',
      'Highlighted edge',
      'Selected edge',
    ]) {
      await expect(
        legendPreview.locator('text').filter({ hasText: text })
      ).toBeVisible();
    }
    await expect(legendPreview.getByText('Nodes', { exact: true })).toHaveCount(
      1
    );
    await expect(legendPreview.locator('circle').first()).toHaveAttribute(
      'cy',
      '0'
    );
    await expect(
      legendPreview.locator('line[stroke="#F59E0B"]').first()
    ).toHaveAttribute('y1', '0');
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Default node' })
    ).toHaveAttribute('x', '32');
    await expect(
      legendPreview.locator('line[stroke="#F59E0B"]').first()
    ).toHaveAttribute('x1', '2');

    await closeLegendEditor(page);
    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(legendPreview).toHaveAttribute('data-legend-theme', 'dark');
    await expect(legendPreview.locator(':scope > rect')).toHaveAttribute(
      'fill',
      '#111827'
    );
    await expect(
      legendPreview.getByText('Legend', { exact: true })
    ).toHaveAttribute('fill', '#F8FAFC');
    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(legendPreview).toHaveAttribute('data-legend-theme', 'light');
    await expandLegendEditor(page);

    await legendTitle.fill('Traversal Key');
    const addEntryButton = page.getByTestId('custom-legend-add-entry');
    const addEntryBoxBefore = await addEntryButton.boundingBox();
    await addEntryButton.click();
    const addEntryBoxAfter = await addEntryButton.boundingBox();
    expect(addEntryBoxBefore).not.toBeNull();
    expect(addEntryBoxAfter).not.toBeNull();
    expect(addEntryBoxAfter.y).toBeCloseTo(addEntryBoxBefore.y, 0);
    await expect(page.getByTestId('custom-legend-entry-label-0')).toBeFocused();
    await expect(page.getByTestId('custom-legend-move-up-0')).toBeDisabled();
    await expect(page.getByTestId('custom-legend-move-down-0')).toBeEnabled();
    await expect(
      page.getByRole('button', { name: 'Delete legend entry 1' })
    ).toBeVisible();
    await expect(page.getByTestId('custom-legend-remove-entry-0')).toHaveText(
      'Delete'
    );
    await expect(legendPreview.getByText('Nodes', { exact: true })).toHaveCount(
      1
    );
    const addedEntryId = await page
      .getByTestId('custom-legend-entry-label-0')
      .evaluate(element =>
        element
          .closest('[data-legend-entry-id]')
          ?.getAttribute('data-legend-entry-id')
      );
    expect(addedEntryId).toBeTruthy();
    const movedEntry = page.locator(`[data-legend-entry-id="${addedEntryId}"]`);
    const movedEntryMoveUp = movedEntry.locator(
      '[data-legend-reorder-action="up"]'
    );
    const movedEntryMoveDown = movedEntry.locator(
      '[data-legend-reorder-action="down"]'
    );
    await page.getByTestId('custom-legend-entry-group-0').fill('hi');
    await page.getByTestId('custom-legend-entry-label-0').fill('Frontier edge');
    await page.getByTestId('custom-legend-entry-kind-0').selectOption('edge');
    await page.getByTestId('custom-legend-entry-color-0').fill('#f59e0b');
    await legendPosition.selectOption('top-left');

    await expect(legendPreview).toHaveAttribute(
      'transform',
      /translate\(16 16\)/
    );
    await expect(legendPosition).toHaveValue('top-left');
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Traversal Key' })
    ).toBeVisible();
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Frontier edge' })
    ).toBeVisible();
    await expect(legendPreview.getByText('hi', { exact: true })).toBeVisible();
    await expect(
      legendPreview.locator('line[stroke="#f59e0b"]')
    ).toHaveAttribute('stroke', '#f59e0b');
    let legendTextOrder = await legendPreview
      .locator('text')
      .evaluateAll(nodes => nodes.map(node => node.textContent));
    expect(legendTextOrder.indexOf('hi')).toBeGreaterThan(-1);
    expect(legendTextOrder.indexOf('Nodes')).toBeGreaterThan(-1);
    expect(legendTextOrder.indexOf('Edges')).toBeGreaterThan(-1);
    expect(legendTextOrder.indexOf('hi')).toBeLessThan(
      legendTextOrder.indexOf('Frontier edge')
    );
    expect(legendTextOrder.indexOf('Frontier edge')).toBeLessThan(
      legendTextOrder.indexOf('Nodes')
    );
    expect(legendTextOrder.indexOf('Nodes')).toBeLessThan(
      legendTextOrder.indexOf('Edges')
    );

    await movedEntryMoveDown.click();
    await expect(page.getByTestId('custom-legend-entry-group-1')).toHaveValue(
      'hi'
    );
    await expect(page.getByTestId('custom-legend-entry-label-1')).toHaveValue(
      'Frontier edge'
    );
    await expect(movedEntryMoveDown).toBeFocused();
    await movedEntryMoveDown.click();
    await expect(page.getByTestId('custom-legend-entry-group-2')).toHaveValue(
      'hi'
    );
    await expect(page.getByTestId('custom-legend-entry-label-2')).toHaveValue(
      'Frontier edge'
    );
    await expect(movedEntryMoveDown).toBeFocused();
    await movedEntryMoveUp.click();
    await expect(page.getByTestId('custom-legend-entry-group-1')).toHaveValue(
      'hi'
    );
    await expect(page.getByTestId('custom-legend-entry-label-1')).toHaveValue(
      'Frontier edge'
    );
    await expect(movedEntryMoveUp).toBeFocused();
    legendTextOrder = await legendPreview
      .locator('text')
      .evaluateAll(nodes => nodes.map(node => node.textContent));
    expect(legendTextOrder.indexOf('Nodes')).toBeLessThan(
      legendTextOrder.indexOf('hi')
    );
    expect(legendTextOrder.indexOf('hi')).toBeLessThan(
      legendTextOrder.indexOf('Frontier edge')
    );
    await expect(graphCanvas(page)).toBeVisible();

    for (let moveCount = 0; moveCount < 10; moveCount += 1) {
      if (await movedEntryMoveDown.isDisabled()) break;
      await movedEntryMoveDown.click();
    }
    await expect(movedEntryMoveDown).toBeDisabled();
    await expect(movedEntryMoveUp).toBeFocused();

    await expect(page.getByTestId('custom-legend-reset')).toHaveText(
      'Reset to Auto'
    );
    await page.getByTestId('custom-legend-reset').click();
    await expect(legendToggle).toBeChecked();
    await expect(legendTitle).toHaveValue('Traversal Key');
    await expect(legendPosition).toHaveValue('auto');
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Traversal Key' })
    ).toBeVisible();
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Frontier edge' })
    ).toBeVisible();
    await expect(movedEntry.locator('input[type="text"]').nth(0)).toHaveValue(
      'hi'
    );
    await expect(movedEntry.locator('input[type="text"]').nth(1)).toHaveValue(
      'Frontier edge'
    );
    await expect(movedEntry.locator('select')).toHaveValue('edge');
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Nodes' })
    ).toBeVisible();
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Edges' })
    ).toBeVisible();
    await closeLegendEditor(page);

    expect(errors).toEqual([]);
  });

  test('clears inspector selections from compact header controls and Escape safely', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );

    const graphNodes = graphNodeCircles(page);
    const firstNode = graphNodes.first();
    const secondNode = graphNodes.nth(1);
    const selectionRing = graphCanvas(page).locator(
      '[data-node-selection-ring-id]'
    );
    const drawSourceRing = graphCanvas(page).locator(
      '[data-node-draw-source-ring-id]'
    );
    await firstNode.click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await expect(
      propertyPanel(page).getByText('Node properties')
    ).toBeVisible();
    await expect(selectionRing).toBeVisible();
    await expect(selectionRing).toHaveAttribute('stroke', '#2F6FD6');
    await expect(selectionRing).toHaveAttribute('r', '25');
    await expect(selectionRing).toHaveAttribute('stroke-width', '1.5');
    await expect(page.getByLabel('Node property scope help')).toHaveCount(0);
    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(page.getByTestId('left-sidebar')).toHaveCSS(
      'background-color',
      'rgb(17, 24, 39)'
    );
    await expect(propertyPanel(page)).toHaveCSS(
      'background-color',
      'rgb(17, 24, 39)'
    );
    await expect(page.getByTestId('left-sidebar')).toHaveCSS(
      'overscroll-behavior-y',
      'contain'
    );
    await expect(propertyPanel(page)).toHaveCSS(
      'overscroll-behavior-y',
      'contain'
    );
    await expect(selectionRing).toHaveAttribute('stroke', '#38BDF8');
    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    await page.getByRole('button', { name: 'Clear node selection' }).click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(firstNode).toHaveAttribute('r', '22');
    await expect(selectionRing).toHaveCount(0);

    await graphCanvas(page)
      .locator('[data-edge-hit-target-id]')
      .first()
      .click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'edge'
    );
    await expect(
      propertyPanel(page).getByText('Edge properties')
    ).toBeVisible();
    await expect(
      page.getByText('Weight/direction: all frames · Color: current frame')
    ).toHaveCount(0);
    await page.getByRole('button', { name: 'Draw Edge' }).click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(propertyPanel(page).getByText('Edge properties')).toHaveCount(
      0
    );
    await firstNode.click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'draw');
    await expect(page.getByTestId('tool-mode-guidance')).toHaveText(
      /^Source \d+ → choose target$/
    );
    await expect(drawSourceRing).toBeVisible();
    await expect(drawSourceRing).toHaveAttribute('stroke', '#0F766E');
    await expect(drawSourceRing).toHaveAttribute('r', '25');
    await expect(drawSourceRing).toHaveAttribute('stroke-width', '1.5');
    await expect(drawSourceRing).toHaveAttribute('stroke-dasharray', '2.5 4');
    await page.keyboard.press('Escape');
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(drawSourceRing).toHaveCount(0);
    await page.getByTestId('tool-button-select').click();

    await firstNode.click();
    await secondNode.click({ modifiers: ['Shift'] });
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'selection'
    );
    await expect(
      propertyPanel(page).getByText('Selection', { exact: true })
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText(/^Appearance on Frame \d+$/)
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText('2 nodes selected', { exact: true })
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByLabel('Visibility change scope')
    ).toHaveValue('frame');
    await expect(
      graphCanvas(page).locator('[data-edge-selection-underlay-id]')
    ).toHaveCount(0);
    const colorGreenButton = page.getByRole('button', { name: 'Color green' });
    await expect(colorGreenButton).toHaveClass(/focus-visible:ring-1/);
    await expect(colorGreenButton).not.toHaveClass(/focus:ring-2/);
    await colorGreenButton.click();
    await expect(colorGreenButton).toBeFocused();
    expect(
      await colorGreenButton.evaluate(button => ({
        focusVisible: button.matches(':focus-visible'),
        boxShadow: window.getComputedStyle(button).boxShadow,
      }))
    ).toEqual({ focusVisible: false, boxShadow: 'none' });
    await page.getByRole('button', { name: 'Clear selection' }).click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );

    await firstNode.click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await expect(firstNode).toHaveAttribute('r', '22');
    await expect(selectionRing).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(firstNode).toHaveAttribute('r', '22');
    await expect(selectionRing).toHaveCount(0);

    await firstNode.click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    const nodeLabelInput = propertyPanel(page).getByLabel('Label', {
      exact: true,
    });
    await nodeLabelInput.fill('Node Alpha');
    await page.getByTestId('frame-duration-input').click({ clickCount: 3 });
    await page.getByTestId('frame-duration-input').type('720');
    await page.getByTestId('frame-duration-input').press('Enter');
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await page.getByLabel('Show caption').check();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await page.getByLabel('Show caption').uncheck();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await nodeLabelInput.focus();
    await page.keyboard.press('Escape');
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await expect(nodeLabelInput).toHaveValue('Node Alpha');

    await page.getByRole('button', { name: 'Draw Edge' }).click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(selectionRing).toHaveCount(0);
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'draw');
    await expect(page.getByTestId('tool-mode-guidance')).toHaveText(
      /^Source \d+ → choose target$/
    );
    await expect(drawSourceRing).toBeVisible();
    await expect(drawSourceRing).toHaveAttribute('stroke-dasharray', '2.5 4');
    const edgeCountBeforeSelfLoop = await graphCanvas(page)
      .locator('[data-edge-path-id]')
      .count();
    await firstNode.click();
    await expect(graphCanvas(page).locator('[data-edge-path-id]')).toHaveCount(
      edgeCountBeforeSelfLoop + 1
    );
    await expect(
      graphCanvas(page).locator('[data-edge-path-id]').last()
    ).toHaveAttribute('d', / C /);
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'edge'
    );
    await expect(drawSourceRing).toHaveCount(0);
    await page.getByRole('button', { name: 'Draw Edge' }).click();
    await firstNode.click();
    await expect(drawSourceRing).toBeVisible();
    await choosePreset(page, 'bfs');
    await page.getByRole('button', { name: 'Draw Edge' }).click();
    await graphNodes.first().click();
    await expect(drawSourceRing).toBeVisible();
    await page.getByTestId('timeline-frame-card').nth(1).click();
    await expect(drawSourceRing).toHaveCount(0);
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'draw');
    await expect(page.getByTestId('tool-mode-guidance')).toHaveText(
      'Choose source, then target'
    );
    await page.keyboard.press('Escape');
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'draw');
    await expect(page.getByTestId('tool-mode-guidance')).toHaveText(
      'Choose source, then target'
    );
    await expect(drawSourceRing).toHaveCount(0);

    await page.getByTestId('tool-button-select').click();
    await firstNode.click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await choosePreset(page, 'dfs');
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(selectionRing).toHaveCount(0);

    expect(errors).toEqual([]);
  });

  test('keeps additive deselection inspector and delete targets aligned', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    const graphNodes = graphNodeCircles(page);
    const firstNode = graphNodes.nth(0);
    const secondNode = graphNodes.nth(1);
    const selectionRings = graphCanvas(page).locator(
      '[data-node-selection-ring-id]'
    );

    await firstNode.click();
    await firstNode.click({ modifiers: ['Shift'] });
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await expect(selectionRings).toHaveCount(0);

    await firstNode.click();
    await secondNode.click({ modifiers: ['Shift'] });
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'selection'
    );
    await secondNode.click({ modifiers: ['Shift'] });

    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await expect(
      propertyPanel(page).getByLabel('Label', { exact: true })
    ).toHaveValue('0');
    await expect(selectionRings).toHaveCount(1);
    await expect(
      graphCanvas(page).locator('[data-node-selection-ring-id="0"]')
    ).toHaveAttribute('data-node-selection-ring-kind', 'primary');
    await expect(
      graphCanvas(page).locator('[data-node-selection-ring-id="1"]')
    ).toHaveCount(0);

    await propertyPanel(page)
      .getByRole('button', {
        name: /^Delete node(?: and \d+ connected edges?)? from project$/,
      })
      .click();
    await expect(
      graphCanvas(page).locator('[data-node-label-id="0"]')
    ).toHaveCount(0);
    await expect(
      graphCanvas(page).locator('[data-node-label-id="1"]')
    ).toBeVisible();
    await expect(page.getByText('Node 0 deleted from project')).toBeVisible();

    expect(errors).toEqual([]);
  });

  test('keeps fit, pan, lock, grid, and temporal mode guidance trustworthy', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.addInitScript(() => {
      window.localStorage.setItem('theme', 'light');
    });
    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'bfs');
    await page.getByTestId('timeline-frame-card').nth(1).click();

    const modeGuidance = page.getByTestId('tool-mode-guidance');
    const editScope = page.getByTestId('timeline-edit-scope');
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'select');
    await expect(modeGuidance).toHaveCount(0);
    await expect(editScope).toHaveCount(0);
    await expect(page.getByTestId('canvas-mode-indicator')).toHaveCount(0);

    await page.getByTestId('tool-button-add').click();
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'add');
    await expect(modeGuidance).toHaveText('Click canvas');
    await expect(editScope).toHaveText('New items start on Frame 2');
    await expect(
      leftSidebar(page).getByText('New items start on Frame 2')
    ).toHaveCount(0);
    await expect(
      page.getByText('New items start on Frame 2', { exact: true })
    ).toHaveCount(1);
    await expect
      .poll(() =>
        graphNodeCircles(page)
          .first()
          .evaluate(
            circle => window.getComputedStyle(circle.parentElement).cursor
          )
      )
      .toBe('not-allowed');

    await page.getByTestId('tool-button-draw').click();
    await expect(modeGuidance).toHaveText('Choose source, then target');
    await expect(editScope).toHaveText('New items start on Frame 2');
    await graphNodeCircles(page).first().click();
    await expect(modeGuidance).toHaveText(/^Source \d+ → choose target$/);
    await expect(modeGuidance).toHaveAttribute(
      'aria-label',
      /Source node 0 selected; choose target/
    );
    await expect
      .poll(() =>
        graphNodeCircles(page)
          .first()
          .evaluate(
            circle => window.getComputedStyle(circle.parentElement).cursor
          )
      )
      .toBe('crosshair');
    await page.getByTestId('tool-button-select').click();
    await expect(modeGuidance).toHaveCount(0);
    await expect(editScope).toHaveCount(0);

    const minorGridLine = graphCanvas(page).locator(
      '[data-grid-level="minor"]'
    );
    const majorGridLine = graphCanvas(page).locator(
      '[data-grid-level="major"]'
    );
    await expect(minorGridLine).toHaveAttribute('stroke', '#E2E8F0');
    await expect(minorGridLine).toHaveAttribute('stroke-opacity', '0.7');
    await expect(minorGridLine).toHaveAttribute('stroke-width', '0.75');
    await expect(majorGridLine).toHaveAttribute('stroke', '#CBD5E1');
    await expect(majorGridLine).toHaveAttribute('stroke-opacity', '0.85');
    await expect(majorGridLine).toHaveAttribute('stroke-width', '1');

    const themeToggle = page.getByRole('button', { name: 'Toggle theme' });
    await themeToggle.click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(minorGridLine).toHaveAttribute('stroke', '#263244');
    await expect(majorGridLine).toHaveAttribute('stroke', '#475569');
    await themeToggle.click();
    await expect(page.locator('html')).not.toHaveClass(/dark/);

    await choosePreset(page, 'multigraph');
    await graphNodeCircles(page).nth(1).click();
    await propertyPanel(page)
      .getByLabel('Label', { exact: true })
      .fill(
        'Executive governance, operating cadence, decision rights, accountability, escalation architecture, cross-functional ownership, risk controls, and quarterly performance review'
      );
    await graphCanvas(page)
      .locator('[data-edge-hit-target-id="e3"]')
      .dispatchEvent('click');
    await propertyPanel(page)
      .getByLabel('Weight / Label', { exact: true })
      .fill(
        'Self-loop control path for exceptions, policy waivers, material risk escalation, executive review, remediation ownership, audit evidence, and final closure approval'
      );
    await page.keyboard.press('Escape');
    await commitInputValue(page.getByLabel('Zoom percent'), 250);
    await page.getByRole('button', { name: 'Fit View' }).click();
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'View fit to graph'
    );
    await expect
      .poll(async () => {
        const bounds = await getRenderedContentViewportBounds(page);
        return Boolean(
          bounds &&
          bounds.left >= 20 &&
          bounds.top >= 20 &&
          bounds.right <= bounds.viewportWidth - 20 &&
          bounds.bottom <= bounds.viewportHeight - 20
        );
      })
      .toBe(true);
    expect(
      Number(await graphCanvas(page).getAttribute('data-view-zoom'))
    ).toBeLessThan(1);

    await page.getByRole('button', { name: 'Force', exact: true }).click();
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'Applied Force layout at 1.0 strength'
    );
    await expect
      .poll(() =>
        graphCanvas(page).evaluate(svg =>
          Array.from(svg.querySelectorAll('[data-node-label-id]')).every(
            label => {
              const circle = label.parentElement?.querySelector(
                'circle[data-node-outline-id]'
              );
              return (
                circle &&
                Math.abs(
                  Number(circle.getAttribute('cx')) -
                    Number(label.getAttribute('x'))
                ) < 0.5 &&
                Math.abs(
                  Number(circle.getAttribute('cy')) -
                    Number(label.getAttribute('y'))
                ) < 20
              );
            }
          )
        )
      )
      .toBe(true);
    await expect
      .poll(async () => {
        const bounds = await getRenderedContentViewportBounds(page);
        return Boolean(
          bounds &&
          bounds.left >= 20 &&
          bounds.top >= 20 &&
          bounds.right <= bounds.viewportWidth - 20 &&
          bounds.bottom <= bounds.viewportHeight - 20
        );
      })
      .toBe(true);

    const firstNode = graphNodeCircles(page).first();
    const nodePositionsBeforePan = JSON.stringify(
      await getNodePositionSnapshot(page)
    );
    const viewBeforePan = JSON.stringify(await getCanvasViewSnapshot(page));
    await page.getByTestId('tool-button-pan').click();
    await expect(modeGuidance).toHaveText('Drag canvas');
    const firstNodeBox = await getRequiredBox(firstNode);
    await page.mouse.move(
      firstNodeBox.x + firstNodeBox.width / 2,
      firstNodeBox.y + firstNodeBox.height / 2
    );
    await page.mouse.down();
    await page.mouse.move(
      firstNodeBox.x + firstNodeBox.width / 2 - 60,
      firstNodeBox.y + firstNodeBox.height / 2 - 40,
      { steps: 6 }
    );
    await page.mouse.up();
    await expect
      .poll(async () => JSON.stringify(await getCanvasViewSnapshot(page)))
      .not.toBe(viewBeforePan);
    expect(JSON.stringify(await getNodePositionSnapshot(page))).toBe(
      nodePositionsBeforePan
    );

    const lockView = page.getByRole('checkbox', { name: 'Lock View' });
    const panButton = page.getByTestId('tool-button-pan');
    await lockView.check();
    await expect(graphCanvas(page)).toHaveAttribute('data-view-locked', 'true');
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'select');
    await expect(modeGuidance).toHaveCount(0);
    await expect(page.getByTestId('view-lock-indicator')).toHaveText(
      'View locked'
    );
    await expect(panButton).toBeDisabled();
    await expect(panButton).toHaveAttribute('title', 'Unlock view to pan');
    await page.evaluate(
      () =>
        new Promise(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
    );

    const dispatchWheel = () =>
      graphCanvas(page).evaluate(svg => {
        const bounds = svg.getBoundingClientRect();
        return svg.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            clientX: bounds.left + bounds.width / 2,
            clientY: bounds.top + bounds.height / 2,
            deltaY: -120,
          })
        );
      });
    const lockedView = JSON.stringify(await getCanvasViewSnapshot(page));
    expect(await dispatchWheel()).toBe(true);
    await expect
      .poll(async () => JSON.stringify(await getCanvasViewSnapshot(page)))
      .toBe(lockedView);

    await page.getByRole('button', { name: 'Force', exact: true }).click();
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'Applied Force layout at 1.0 strength'
    );
    await expect
      .poll(async () => JSON.stringify(await getCanvasViewSnapshot(page)))
      .toBe(lockedView);

    await choosePreset(page, 'dfs');
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'Loaded DFS · view preserved'
    );
    await expect
      .poll(async () => JSON.stringify(await getCanvasViewSnapshot(page)))
      .toBe(lockedView);

    await lockView.uncheck();
    await expect(graphCanvas(page)).toHaveAttribute(
      'data-view-locked',
      'false'
    );
    await expect(panButton).toBeEnabled();
    await page.evaluate(
      () =>
        new Promise(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
    );
    const unlockedView = JSON.stringify(await getCanvasViewSnapshot(page));
    expect(await dispatchWheel()).toBe(false);
    await expect
      .poll(async () => JSON.stringify(await getCanvasViewSnapshot(page)))
      .not.toBe(unlockedView);

    expect(errors).toEqual([]);
  });

  test('exits Script Mode with Escape only when not editing code', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    await page.getByRole('button', { name: 'Script Mode' }).click();
    await expect(page.getByTestId('script-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('script-modal')).toBeHidden();

    await page.getByRole('button', { name: 'Script Mode' }).click();
    const scriptEditor = page.getByTestId('script-modal').locator('textarea');
    await scriptEditor.fill('api.push({ description: "Keep editing" });');
    await scriptEditor.focus();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('script-modal')).toBeVisible();
    await expect(scriptEditor).toHaveValue(
      'api.push({ description: "Keep editing" });'
    );
    await page.getByRole('button', { name: 'Cancel' }).click();

    expect(errors).toEqual([]);
  });

  test('shows Curve Amount only in Curved edge routing', async ({ page }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    const curveAmount = page.getByRole('slider', { name: 'Curve Amount' });
    await expect(
      page.getByRole('slider', { name: 'Force strength' })
    ).toBeVisible();
    await expect(page.getByLabel('Force strength help')).toHaveCount(0);
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await expect(page.getByText('Gravity (force)')).toHaveCount(0);
    await expect(page.getByLabel('Edge routing')).toHaveValue('straight');
    await expect(curveAmount).toHaveCount(0);
    await expect(page.getByLabel('Curve Amount value')).toHaveCount(0);
    await expect(page.getByLabel('Curve Amount help')).toHaveCount(0);

    const firstEdgePath = graphCanvas(page).locator('[data-edge-path-id="e0"]');
    await expect(firstEdgePath).toBeVisible();
    const straightPath = await firstEdgePath.getAttribute('d');
    expect(straightPath).toContain(' L ');
    expect(straightPath).not.toContain(' C ');

    await page.getByLabel('Edge routing').selectOption('bezier');
    await expect(curveAmount).toBeEnabled();
    await expect(page.getByLabel('Curve Amount help')).toHaveCount(0);
    await expect
      .poll(() => firstEdgePath.getAttribute('d'))
      .not.toBe(straightPath);

    const curvedPathBefore = await firstEdgePath.getAttribute('d');
    expect(curvedPathBefore).toContain(' C ');

    await setRangeValue(page, 'Curve Amount', 100);
    await expect
      .poll(() => firstEdgePath.getAttribute('d'))
      .not.toBe(curvedPathBefore);
    const curvedPathAfter = await firstEdgePath.getAttribute('d');
    expect(curvedPathAfter).toContain(' C ');

    expect(errors).toEqual([]);
  });

  test('supports full project JSON export and import', async ({ page }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    await openExportMenu(page);
    await expect(page.getByTestId('project-export-button')).toBeVisible();
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('project-export-button').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.graphviz\.json$/);
    const exportedProject = await readJsonDownload(download);
    expect(exportedProject.settings.viewportSize.width).toBeGreaterThan(0);
    expect(exportedProject.settings.viewportSize.height).toBeGreaterThan(0);
    await closeExportMenu(page);

    await openImportMenu(page);
    await expect(page.getByTestId('project-import-button')).toBeVisible();
    await page
      .getByTestId('project-import-input')
      .setInputFiles(fixturePath('sample-project.graphviz.json'));
    await expect(page.getByText('Project imported')).toBeVisible();
    await expect(graphCanvas(page)).toBeVisible();
    await expect(page.getByText(/^Frame \d+$/)).toHaveCount(2);
    await expect(
      page.getByPlaceholder('Describe what happens on this frame...')
    ).toHaveValue('Imported fixture frame two');
    await expect(page.getByLabel('Show caption')).not.toBeChecked();
    await expect(page.getByTestId('frame-caption-overlay')).toHaveCount(0);
    await expect(page.getByLabel('Edge routing')).toHaveValue('bezier');
    await expect(page.getByLabel('Force strength value')).toHaveValue('1.2');
    await expect(page.getByLabel('Show Grid')).toBeChecked();
    await expect(page.getByLabel('Snap to Grid')).not.toBeChecked();
    await expect(
      page.getByRole('checkbox', { name: /^Legend$/ })
    ).toBeChecked();
    await expect(page.getByTestId('custom-export-legend')).toBeVisible();
    await expect(
      page
        .getByTestId('custom-export-legend')
        .locator('text')
        .filter({ hasText: 'Nodes' })
    ).toBeVisible();
    await expect
      .poll(async () => {
        const snapshot = await getCanvasViewSnapshot(page);
        return {
          x: Number(snapshot.x),
          y: Number(snapshot.y),
          zoom: Number(snapshot.zoom),
        };
      })
      .toEqual({ x: 120, y: 80, zoom: 0.9 });

    let exportMenu = await openExportMenu(page);
    const roundTripDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('project-export-button'),
      filenamePattern: /\.graphviz\.json$/,
    });
    const roundTripProject = await readJsonDownload(roundTripDownload);
    expect(roundTripProject.settings.viewState).toEqual({
      zoom: 0.9,
      x: 120,
      y: 80,
    });
    expect(roundTripProject.settings.viewportSize.width).toBeGreaterThan(0);
    expect(roundTripProject.settings.viewportSize.height).toBeGreaterThan(0);
    expect(roundTripProject.settings.globalSettings.forceStrength).toBe(1.2);
    await closeExportMenu(page);

    await openImportMenu(page);
    await page
      .getByTestId('project-import-input')
      .setInputFiles(fixturePath('invalid-project.graphviz.json'));
    await expect(page.getByText(/Project import error:/)).toBeVisible();
    await expect(graphCanvas(page)).toBeVisible();
    await expect(
      page.getByPlaceholder('Describe what happens on this frame...')
    ).toHaveValue('Imported fixture frame two');

    expect(errors).toEqual([]);
  });

  test('derives edge visibility from not-shown endpoint nodes', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    const edgeParts = edgeId =>
      graphCanvas(page).locator(
        [
          `[data-edge-path-id="${edgeId}"]`,
          `[data-edge-arrowhead-id="${edgeId}"]`,
          `[data-edge-label-id="${edgeId}"]`,
          `[data-edge-hit-target-id="${edgeId}"]`,
        ].join(',')
      );
    const expectSvgEdgeVisibility = (svgText, edgeId, visible) => {
      const fragments = [
        `data-edge-path-id="${edgeId}"`,
        `data-edge-arrowhead-id="${edgeId}"`,
        `data-edge-label-id="${edgeId}"`,
      ];
      fragments.forEach(fragment => {
        if (visible) expect(svgText).toContain(fragment);
        else expect(svgText).not.toContain(fragment);
      });
      expect(svgText).not.toContain(`data-edge-hit-target-id="${edgeId}"`);
    };

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    await openImportMenu(page);
    await page
      .getByTestId('project-import-input')
      .setInputFiles(fixturePath('effective-edge-visibility.graphviz.json'));
    await expect(page.getByText('Project imported')).toBeVisible();
    await expect(graphCanvas(page)).toBeVisible();
    await expect(
      page.getByTestId('timeline-frame-scroller').getByText('Node B not shown')
    ).toBeVisible();

    await expect(
      graphCanvas(page).locator('[data-node-label-id="B"]')
    ).toHaveCount(0);
    await expect(edgeParts('eAB')).toHaveCount(0);
    await expect(edgeParts('eBC')).toHaveCount(0);
    await expect(
      graphCanvas(page).locator('[data-edge-path-id="eAC"]')
    ).toHaveCount(1);
    await expect(
      graphCanvas(page).locator('[data-edge-arrowhead-id="eAC"]')
    ).toHaveCount(1);
    await expect(
      graphCanvas(page).locator('[data-edge-label-id="eAC"]')
    ).toHaveCount(1);
    await expect(
      graphCanvas(page).locator('[data-edge-hit-target-id="eAC"]')
    ).toHaveCount(1);

    let exportMenu = await openExportMenu(page);
    const previewSvgText = await getPreviewSvgText(page);
    expectSvgEdgeVisibility(previewSvgText, 'eAB', false);
    expectSvgEdgeVisibility(previewSvgText, 'eBC', false);
    expectSvgEdgeVisibility(previewSvgText, 'eAC', true);

    const svgDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const svgPath = await svgDownload.path();
    expect(svgPath).not.toBeNull();
    const exportedSvgText = await fs.readFile(svgPath, 'utf8');
    expectSvgEdgeVisibility(exportedSvgText, 'eAB', false);
    expectSvgEdgeVisibility(exportedSvgText, 'eBC', false);
    expectSvgEdgeVisibility(exportedSvgText, 'eAC', true);

    const projectDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('project-export-button'),
      filenamePattern: /\.graphviz\.json$/,
    });
    const exportedProject = await readJsonDownload(projectDownload);
    expect(exportedProject.graph.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'eAB', visible: true }),
        expect.objectContaining({ id: 'eBC', visible: true }),
        expect.objectContaining({ id: 'eAC', visible: true }),
      ])
    );
    expect(exportedProject.timeline.steps[0].nodeOverrides.B.visible).toBe(
      false
    );
    expect(exportedProject.timeline.steps[0].edgeOverrides).toEqual({});
    expect(exportedProject.timeline.steps[1].edgeOverrides.eAC.visible).toBe(
      false
    );
    await closeExportMenu(page);

    await page.getByText('Frame 2', { exact: true }).click();
    await expect(
      graphCanvas(page).locator('[data-node-label-id="B"]')
    ).toBeVisible();
    await expect(
      graphCanvas(page).locator('[data-edge-path-id="eAB"]')
    ).toHaveCount(1);
    await expect(
      graphCanvas(page).locator('[data-edge-path-id="eBC"]')
    ).toHaveCount(1);
    await expect(edgeParts('eAC')).toHaveCount(0);

    await graphCanvas(page).locator('[data-edge-hit-target-id="eAB"]').click({
      force: true,
    });
    await expect(
      propertyPanel(page).getByText('Edge properties')
    ).toBeVisible();
    await page.getByText('Frame 1', { exact: true }).click();
    await expect(edgeParts('eAB')).toHaveCount(0);
    await expect(
      propertyPanel(page).getByText('Edge properties')
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText(
        'Edge eAB is hidden because Node B is hidden on Frame 1'
      )
    ).toBeVisible();
    await expect(
      page
        .getByTestId('presence-recovery-affordance')
        .getByText('1 object hidden on this frame')
    ).toBeVisible();

    await propertyPanel(page).getByTestId('inspector-clear-selection').click();
    await expect(
      propertyPanel(page).getByText('Canvas settings')
    ).toBeVisible();
    await expect(page.getByTestId('canvas-hud-stack')).toBeVisible();
    await expect(page.getByTestId('canvas-mode-indicator')).toHaveCount(0);
    const recoveryAffordance = page.getByTestId('presence-recovery-affordance');
    await expect(
      recoveryAffordance.getByText('1 object hidden on this frame')
    ).toBeVisible();
    await recoveryAffordance
      .getByRole('button', { name: /1 object hidden on this frame/i })
      .click();
    await expect(recoveryAffordance.getByText('Node B')).toBeVisible();
    await recoveryAffordance
      .getByRole('button', { name: 'Show on this frame' })
      .click();
    await expect(
      graphCanvas(page).locator('[data-node-label-id="B"]')
    ).toBeVisible();
    await expect(
      graphCanvas(page).locator('[data-edge-path-id="eAB"]')
    ).toHaveCount(1);
    await expect(
      graphCanvas(page).locator('[data-edge-path-id="eBC"]')
    ).toHaveCount(1);

    expect(errors).toEqual([]);
  });

  test('keeps multi-selection presence recovery available across frames', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await page.getByRole('button', { name: '+ Keyframe' }).click();
    await page.getByRole('button', { name: '+ Keyframe' }).click();
    await expect(page.getByText(/^Frame \d+$/)).toHaveCount(3);
    await page.getByText('Frame 1', { exact: true }).click();

    const graphNodes = graphNodeCircles(page);
    await graphNodes.nth(0).click();
    await graphNodes.nth(1).click({ modifiers: ['Shift'] });
    await graphNodes.nth(2).click({ modifiers: ['Shift'] });
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'selection'
    );
    await expect(
      propertyPanel(page).getByText('3 of 3 shown on Frame 1')
    ).toBeVisible();

    await propertyPanel(page)
      .getByRole('button', { name: 'Hide selected nodes on this frame' })
      .click();
    await expect(graphNodeCircles(page)).toHaveCount(2);
    await expect(
      propertyPanel(page).getByText('0 of 3 shown on Frame 1')
    ).toBeVisible();
    await expect(page.getByTestId('presence-recovery-affordance')).toHaveCount(
      0
    );
    await expect(
      propertyPanel(page).getByRole('button', {
        name: 'Show selected nodes on this frame',
      })
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByRole('button', { name: 'Show selected onward' })
    ).toHaveCount(0);

    await page.getByText('Frame 2', { exact: true }).click();
    await expect(graphNodeCircles(page)).toHaveCount(5);
    await expect(
      propertyPanel(page).getByText('3 of 3 shown on Frame 2')
    ).toBeVisible();
    await propertyPanel(page)
      .getByLabel('Visibility change scope')
      .selectOption('following');
    await propertyPanel(page)
      .getByRole('button', {
        name: 'Hide selected nodes on this and following frames',
      })
      .click();
    await expect(graphNodeCircles(page)).toHaveCount(2);
    await expect(
      propertyPanel(page).getByText('0 of 3 shown on Frame 2')
    ).toBeVisible();
    await page.getByText('Frame 3', { exact: true }).click();
    await expect(graphNodeCircles(page)).toHaveCount(2);
    await page.getByText('Frame 2', { exact: true }).click();
    await propertyPanel(page)
      .getByRole('button', {
        name: 'Show selected nodes on this and following frames',
      })
      .click();
    await expect(graphNodeCircles(page)).toHaveCount(5);
    await page.getByText('Frame 3', { exact: true }).click();
    await expect(graphNodeCircles(page)).toHaveCount(5);
    await page.getByText('Frame 1', { exact: true }).click();
    await expect(graphNodeCircles(page)).toHaveCount(2);
    await propertyPanel(page)
      .getByLabel('Visibility change scope')
      .selectOption('frame');
    await expect(
      propertyPanel(page).getByRole('button', {
        name: 'Show selected nodes on this frame',
      })
    ).toBeVisible();
    await propertyPanel(page)
      .getByRole('button', {
        name: 'Show selected nodes on this frame',
      })
      .click();
    await expect(graphNodeCircles(page)).toHaveCount(5);

    expect(errors).toEqual([]);
  });

  test('reports hidden-node incident edges from the project graph', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await openImportMenu(page);
    await page
      .getByTestId('project-import-input')
      .setInputFiles(fixturePath('effective-edge-visibility.graphviz.json'));
    await expect(page.getByText('Project imported')).toBeVisible();

    await page.getByText('Frame 2', { exact: true }).click();
    await graphCanvas(page)
      .locator('[data-node-label-id="B"]')
      .locator('..')
      .click();
    await page.getByText('Frame 1', { exact: true }).click();

    await expect(
      propertyPanel(page).getByText('Node B is hidden on Frame 1')
    ).toBeVisible();
    await expect(
      propertyPanel(page).getByText('Connected edges (2)', { exact: true })
    ).toBeVisible();
    await expect(propertyPanel(page).getByText(/^eAB:/)).toBeVisible();
    await expect(propertyPanel(page).getByText(/^eBC:/)).toBeVisible();
    await expect(
      propertyPanel(page).getByRole('button', {
        name: 'Delete node and 2 connected edges from project',
      })
    ).toHaveAttribute(
      'title',
      'Remove this node and its 2 connected edges from the entire project.'
    );
    await expect(page.getByTestId('presence-recovery-affordance')).toHaveCount(
      0
    );

    await page.getByText('Frame 2', { exact: true }).click();
    await graphCanvas(page).locator('[data-edge-hit-target-id="eAB"]').click({
      force: true,
    });
    await page.getByText('Frame 1', { exact: true }).click();
    await expect(
      propertyPanel(page).getByText(
        'Edge eAB is hidden because Node B is hidden on Frame 1'
      )
    ).toBeVisible();
    await expect(
      page
        .getByTestId('presence-recovery-affordance')
        .getByText('1 object hidden on this frame')
    ).toBeVisible();

    expect(errors).toEqual([]);
  });

  test('opens consolidated import and export menus', async ({ page }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    const importMenu = await openImportMenu(page);
    await expect(importMenu).toHaveAttribute('data-modal-frame', 'true');
    await expect(importMenu.locator('[data-modal-shell="true"]')).toBeVisible();
    await expect(
      importMenu.getByRole('heading', { name: 'Import' })
    ).toBeVisible();
    await expect(importMenu.getByText('Graph Studio project')).toBeVisible();
    await expect(importMenu.getByText('Graph Viz project')).toHaveCount(0);
    await expect(
      importMenu.getByRole('button', { name: 'Upload Project File' })
    ).toBeVisible();
    await expect(
      importMenu.getByRole('button', { name: 'Paste Project JSON' })
    ).toBeVisible();
    await expect(
      importMenu.getByRole('button', { name: 'Paste / Import Edge List' })
    ).toBeVisible();
    await expect(
      importMenu.getByText(/Choose zero-based or one-based IDs/)
    ).toBeVisible();
    await importMenu.getByRole('button', { name: 'Cancel' }).click();
    await expect(importMenu).toBeHidden();

    const exportMenu = await openExportMenu(page);
    await expect(exportMenu).toHaveAttribute('data-modal-frame', 'true');
    await expect(exportMenu.locator('[data-modal-shell="true"]')).toBeVisible();
    await expect(
      exportMenu.getByRole('heading', { name: 'Export' })
    ).toBeVisible();
    await expect(
      exportMenu.getByText('Selected Frame Image', { exact: true })
    ).toBeVisible();
    await exportMenu.getByRole('button', { name: 'Export Edge List' }).click();
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      /Edge list copied to clipboard|Clipboard unavailable/
    );
    const parserModal = page.getByTestId('parser-modal');
    if (await parserModal.isVisible()) {
      await expect(parserModal.locator('textarea')).not.toHaveValue('');
      await parserModal.getByRole('button', { name: 'Cancel' }).click();
    }
    await closeExportMenu(page);

    expect(errors).toEqual([]);
  });

  test('validates edge-list imports atomically with strict CP format', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'bfs');

    const originalDescription = await page
      .getByPlaceholder('Describe what happens on this frame...')
      .inputValue();
    const originalNodeCount = await graphNodeCircles(page).count();
    const originalEdgeCount = await graphCanvas(page)
      .locator('[data-edge-path-id]')
      .count();

    const parserModal = await openEdgeListParser(page);
    await expect(parserModal.getByLabel('Vertex IDs')).toHaveValue('0');
    await expect(parserModal.getByLabel('Edge values')).toHaveValue('weight');
    const parserEditor = parserModal.locator('textarea');
    const invalidCases = [
      {
        input: 'n m\n0 1\n1 2\n2 3',
        message: /Header n must be an integer/,
      },
      {
        input: '4 10\n0 1\n1 2\n2 3',
        message: /Header declares 10 edge rows but found 3/,
      },
      {
        input: '4 2\n0 1\n1 2\n2 3\n3 0',
        message: /Header declares 2 edge rows but found 4/,
      },
      {
        input: '5 4\n0 1\n1\n2 3\n3 4',
        message: /Line 3 must be "u v" or "u v weight"/,
      },
      {
        input: '5 4\n0,1\n1-2\n2->3\n3:4',
        message: /Line 2 must be "u v" or "u v weight"/,
      },
      {
        input: '5 4\n0 1 7 hello\n1 2 weight=3\n2 3 4 5 6\n3 4 banana',
        message: /Line 2 must be "u v" or "u v weight"/,
      },
      {
        input: '5 4\n0 1\n1 2\n2 99\n-1 3',
        message: /Line 4 node id 99 is out of range 0\.\.4/,
      },
      {
        input: '5 4',
        message: /Header declares 4 edge rows but found 0/,
      },
    ];

    for (const { input, message } of invalidCases) {
      await parserEditor.fill(input);
      await expect(parserModal.getByRole('alert')).toBeHidden();
      await parserModal.getByRole('button', { name: 'Generate graph' }).click();
      await expect(parserModal).toBeVisible();
      await expect(parserModal.getByRole('alert')).toContainText(message);
      await expect(graphNodeCircles(page)).toHaveCount(originalNodeCount);
      await expect(
        graphCanvas(page).locator('[data-edge-path-id]')
      ).toHaveCount(originalEdgeCount);
      await expect(
        page.getByPlaceholder('Describe what happens on this frame...')
      ).toHaveValue(originalDescription);
    }

    await parserModal.getByRole('button', { name: 'Cancel' }).click();
    await expect(parserModal).toBeHidden();
    await expect(graphNodeCircles(page)).toHaveCount(originalNodeCount);
    await expect(graphCanvas(page).locator('[data-edge-path-id]')).toHaveCount(
      originalEdgeCount
    );

    const validParserModal = await openEdgeListParser(page);
    await validParserModal
      .locator('textarea')
      .fill('5 6\n0 1 7\n1 2 -3\n0 1 8\n2 2 4\n3 4\n1 4 0');
    await validParserModal
      .getByRole('button', { name: 'Generate graph' })
      .click();
    await expect(validParserModal).toBeHidden();
    const status = page.getByTestId('graph-studio-status');
    await expect(status).toHaveText('Graph parsed: 5 nodes / 6 edges');
    await expect(status).toHaveAttribute('data-status-tone', 'success');
    await expectTooltipInsideViewport(status);
    await expect(graphNodeCircles(page)).toHaveCount(5);
    await expect(graphCanvas(page).locator('[data-edge-path-id]')).toHaveCount(
      6
    );
    await expect(
      graphCanvas(page).locator('[data-edge-label-id="e0"]')
    ).toContainText('7');
    await expect(
      graphCanvas(page).locator('[data-edge-label-background]')
    ).toHaveCount(0);
    await expect(
      graphCanvas(page).locator('[data-edge-label-halo]')
    ).toHaveCount(0);
    await expect(
      graphCanvas(page).locator('[data-edge-label-id="e1"]')
    ).toContainText('-3');
    await expect(
      graphCanvas(page).locator('[data-edge-label-id="e3"]')
    ).toContainText('4');
    await expect
      .poll(() =>
        graphCanvas(page).evaluate((svg, selector) => {
          const canvasBounds = svg.getBoundingClientRect();
          return Array.from(svg.querySelectorAll(selector)).every(circle => {
            const bounds = circle.getBoundingClientRect();
            return (
              bounds.left >= canvasBounds.left - 1 &&
              bounds.top >= canvasBounds.top - 1 &&
              bounds.right <= canvasBounds.right + 1 &&
              bounds.bottom <= canvasBounds.bottom + 1
            );
          });
        }, nodeCircleSelector)
      )
      .toBe(true);

    expect(errors).toEqual([]);
  });

  test('round-trips exported multi-edges and loops through strict input', async ({
    context,
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'multigraph');

    const exportMenu = await openExportMenu(page);
    await exportMenu.getByRole('button', { name: 'Export Edge List' }).click();
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'Edge list copied. IDs renumbered from 0; use Project export to preserve direction and styling.'
    );
    const exported = await page.evaluate(() => navigator.clipboard.readText());
    expect(exported).toBe(
      ['3 6', '0 1', '0 1', '0 1', '1 1', '1 2', '2 0'].join('\n')
    );
    await closeExportMenu(page);

    const parserModal = await openEdgeListParser(page);
    await parserModal.locator('textarea').fill(exported);
    await parserModal.getByRole('button', { name: 'Generate graph' }).click();
    await expect(parserModal).toBeHidden();
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'Graph parsed: 3 nodes / 6 edges'
    );
    await expect(graphNodeCircles(page)).toHaveCount(3);
    await expect(graphCanvas(page).locator('[data-edge-path-id]')).toHaveCount(
      6
    );

    expect(errors).toEqual([]);
  });

  test('keeps import and export menus usable on mobile', async ({ page }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await page.getByTestId('mobile-tools-toggle').click();

    await page.getByTestId('tool-button-draw').click();
    await expect(page.getByTestId('tool-mode-guidance')).toHaveText(
      'Choose source, then target'
    );
    await page.getByRole('button', { name: 'Dismiss tools overlay' }).click();
    await expect(page.getByTestId('mobile-mode-guidance')).toHaveText(
      'Draw Edge · Choose source, then target'
    );
    await expect(page.getByTestId('timeline-edit-scope')).toHaveText(
      'New items start on Frame 1'
    );
    await expect(page.getByTestId('canvas-mode-indicator')).toHaveCount(0);
    await page.getByTestId('mobile-tools-toggle').click();

    const importButton = page.getByTestId('open-import-menu');
    await importButton.scrollIntoViewIfNeeded();
    await importButton.click();
    const importMenu = page.getByTestId('import-menu-modal');
    await expect(importMenu).toBeVisible();
    await expect(
      importMenu.getByRole('button', { name: 'Upload Project File' })
    ).toBeVisible();
    await importMenu.getByRole('button', { name: 'Cancel' }).click();

    const exportButton = page.getByTestId('open-export-menu');
    await exportButton.scrollIntoViewIfNeeded();
    await exportButton.click();
    const exportMenu = page.getByTestId('export-menu-modal');
    await expect(exportMenu).toBeVisible();
    await expect(exportMenu.getByLabel('PNG Scale')).toBeVisible();
    await expect(exportMenu.getByLabel('Image Framing')).toBeVisible();
    await expectExportPreview(page);
    await exportMenu
      .getByTestId('export-frame-range-controls')
      .scrollIntoViewIfNeeded();
    await expect(
      exportMenu.getByTestId('export-frame-range-controls')
    ).toBeVisible();

    const exportDialogBox = await exportMenu.getByRole('dialog').boundingBox();
    expect(exportDialogBox).not.toBeNull();
    expect(exportDialogBox.x).toBeGreaterThanOrEqual(0);
    expect(exportDialogBox.x + exportDialogBox.width).toBeLessThanOrEqual(390);

    expect(errors).toEqual([]);
  });

  test('previews the current frame with the selected image framing', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    const exportMenu = await openExportMenu(page);
    const previewImage = await expectExportPreview(page);
    await expect(exportMenu.getByLabel('Image Framing')).toHaveValue(
      'viewport'
    );
    await exportMenu.getByLabel('Image Framing').selectOption('fit');
    await expect
      .poll(async () =>
        getSvgRootAttribute(
          await getPreviewSvgText(page),
          'data-export-framing'
        )
      )
      .toBe('fit');
    const fitPreviewUrl = await previewImage.getAttribute('src');
    expect(fitPreviewUrl).toMatch(/^data:image\/svg\+xml/);
    await expect(exportMenu.getByLabel('Image Framing')).toHaveValue('fit');
    await expect(
      exportMenu.getByTestId('export-preview-panel')
    ).toHaveAttribute('data-preview-framing', 'fit');
    const fitPreviewSvgText = await previewImage.evaluate(async image =>
      (await fetch(image.src)).text()
    );
    expect(getSvgRootAttribute(fitPreviewSvgText, 'data-export-framing')).toBe(
      'fit'
    );
    expectReasonableFittedViewBox(fitPreviewSvgText);
    await expect(
      exportMenu.getByTestId('export-preview-section')
    ).toContainText(
      'PNG/SVG match this preview. Video and slides preserve the editor view inside a 16:9 frame; graph, text, and overlays scale together.'
    );
    await expect(exportMenu.getByTestId('image-export-controls')).toContainText(
      'Editor view preserves your composition, including text and overlays. Fit graph deliberately resizes the graph. PNG scale changes resolution only.'
    );

    await exportMenu.getByLabel('Image Framing').selectOption('viewport');
    await expect(
      exportMenu.getByTestId('export-preview-panel')
    ).toHaveAttribute('data-preview-framing', 'viewport');
    await expectExportPreview(page);
    await expect
      .poll(() => previewImage.getAttribute('src'))
      .not.toBe(fitPreviewUrl);
    const viewportPreviewUrl = await previewImage.getAttribute('src');
    const viewportPreviewSvgText = await previewImage.evaluate(async image =>
      (await fetch(image.src)).text()
    );
    expect(
      getSvgRootAttribute(viewportPreviewSvgText, 'data-export-framing')
    ).toBe('viewport');
    await exportMenu.getByLabel('Image Framing').selectOption('fit');
    await expect(
      exportMenu.getByTestId('export-preview-panel')
    ).toHaveAttribute('data-preview-framing', 'fit');
    await expectExportPreview(page);
    await expect
      .poll(() => previewImage.getAttribute('src'))
      .not.toBe(viewportPreviewUrl);

    await exportMenu.getByLabel('Image Framing').selectOption('slide');
    await expect(exportMenu.getByLabel('Image Framing')).toHaveValue('slide');
    await expect(
      exportMenu.getByTestId('export-preview-panel')
    ).toHaveAttribute('data-preview-framing', 'slide');
    await expectExportPreview(page);
    await expect
      .poll(() =>
        previewImage.evaluate(async image => (await fetch(image.src)).text())
      )
      .toContain('data-export-framing="slide"');
    const slidePreviewSvgText = await previewImage.evaluate(async image =>
      (await fetch(image.src)).text()
    );
    expectSlideFramedSvg(slidePreviewSvgText);

    expect(errors).toEqual([]);
  });

  test('viewport review preserves the captured editor world region after resize', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'multigraph');
    await commitInputValue(page.getByLabel('Zoom percent'), 180);
    await page.getByRole('button', { name: 'Pan' }).click();

    const canvasBox = await getRequiredBox(graphCanvas(page));
    await page.mouse.move(
      canvasBox.x + canvasBox.width / 2,
      canvasBox.y + canvasBox.height / 2
    );
    await page.mouse.down();
    await page.mouse.move(
      canvasBox.x + canvasBox.width / 2 + 135,
      canvasBox.y + canvasBox.height / 2 - 85,
      { steps: 8 }
    );
    await page.mouse.up();

    const reviewedEditorCamera = await graphCanvas(page).evaluate(svg => {
      const bounds = svg.getBoundingClientRect();
      return {
        x: Number(svg.getAttribute('data-view-x')),
        y: Number(svg.getAttribute('data-view-y')),
        zoom: Number(svg.getAttribute('data-view-zoom')),
        width: bounds.width,
        height: bounds.height,
      };
    });
    expect(reviewedEditorCamera.zoom).toBeCloseTo(1.8, 5);
    const reviewedWorldBounds = getVisibleWorldBounds(reviewedEditorCamera);

    const exportMenu = await openExportMenu(page);
    await exportMenu.getByLabel('Image Framing').selectOption('viewport');
    await expect
      .poll(async () =>
        getSvgRootAttribute(
          await getPreviewSvgText(page),
          'data-export-framing'
        )
      )
      .toBe('viewport');
    const previewImage = await expectExportPreview(page);
    const previewSource = await previewImage.getAttribute('src');
    const reviewedPreviewSvg = await getPreviewSvgText(page);
    expect(
      Number(getSvgRootAttribute(reviewedPreviewSvg, 'width'))
    ).toBeCloseTo(reviewedEditorCamera.width, 0);
    expect(
      Number(getSvgRootAttribute(reviewedPreviewSvg, 'height'))
    ).toBeCloseTo(reviewedEditorCamera.height, 0);
    const exportViewState = getGraphViewTransform(reviewedPreviewSvg);
    expect(exportViewState.zoom).toBeCloseTo(reviewedEditorCamera.zoom, 5);
    expect(exportViewState.x).toBeCloseTo(reviewedEditorCamera.x, 5);
    expect(exportViewState.y).toBeCloseTo(reviewedEditorCamera.y, 5);
    const mappedBounds = getMappedBounds(reviewedWorldBounds, exportViewState);
    expect(mappedBounds.minX).toBeCloseTo(0, 2);
    expect(mappedBounds.minY).toBeCloseTo(0, 2);

    await page.setViewportSize({ width: 1900, height: 650 });
    await expect
      .poll(async () => {
        const resizedCanvasBox = await graphCanvas(page).boundingBox();
        return resizedCanvasBox
          ? Math.abs(resizedCanvasBox.width - reviewedEditorCamera.width)
          : 0;
      })
      .toBeGreaterThan(50);
    await expect(previewImage).toHaveAttribute('src', previewSource);
    expect(await getPreviewSvgText(page)).toBe(reviewedPreviewSvg);

    const svgDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const svgPath = await svgDownload.path();
    expect(svgPath).not.toBeNull();
    expect(await fs.readFile(svgPath, 'utf8')).toBe(reviewedPreviewSvg);

    expect(errors).toEqual([]);
  });

  test('renders export preview and SVG without editor selection state', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    const graphNodes = graphNodeCircles(page);
    const firstNode = graphNodes.first();
    await firstNode.click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );
    await expect(firstNode).toHaveAttribute('r', '22');
    await expect(
      graphCanvas(page).locator('[data-node-selection-ring-id]')
    ).toBeVisible();

    let exportMenu = await openExportMenu(page);
    await expect(
      exportMenu.getByTestId('export-preview-panel')
    ).toHaveAttribute('data-preview-chrome', 'true');
    let previewSvgText = await getPreviewSvgText(page);
    expect(getSvgRootAttribute(previewSvgText, 'data-export-framing')).toBe(
      'viewport'
    );
    const previewViewBox = expectReasonableFittedViewBox(previewSvgText);
    let previewState = await getSvgPresentationState(page, previewSvgText);
    expect(previewState.firstNode).toMatchObject({
      r: 22,
      strokeWidth: 2,
    });
    expect(previewState.edgeSelectionUnderlayCount).toBe(0);

    const svgDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const svgPath = await svgDownload.path();
    expect(svgPath).not.toBeNull();
    const exportedSvgText = await fs.readFile(svgPath, 'utf8');
    expect(getSvgRootAttribute(exportedSvgText, 'data-export-framing')).toBe(
      'viewport'
    );
    expect(exportedSvgText).not.toContain('data-preview-chrome');
    expect(getSvgViewBox(exportedSvgText)).toEqual(previewViewBox);
    const exportedState = await getSvgPresentationState(page, exportedSvgText);
    expect(exportedState.firstNode).toMatchObject({
      r: 22,
      strokeWidth: 2,
    });
    expect(exportedState.edgeSelectionUnderlayCount).toBe(0);
    await closeExportMenu(page);
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'node'
    );

    await graphCanvas(page).locator('[data-edge-hit-target-id="e0"]').click();
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'edge'
    );
    const selectedEdgePath = graphCanvas(page).locator(
      '[data-edge-path-id="e0"]'
    );
    await expect(
      graphCanvas(page).locator('[data-edge-selection-underlay-id="e0"]')
    ).toBeVisible();
    await expect(selectedEdgePath).toHaveAttribute('stroke', '#64748B');
    await expect
      .poll(async () =>
        Number(await selectedEdgePath.getAttribute('stroke-width'))
      )
      .toBeCloseTo(2.2, 3);
    exportMenu = await openExportMenu(page);
    previewState = await getSvgPresentationState(
      page,
      await getPreviewSvgText(page)
    );
    expect(previewState.firstEdge.stroke).toBe('#64748B');
    expect(previewState.firstEdge.strokeWidth).toBeCloseTo(2.2, 3);
    expect(previewState.edgeSelectionUnderlayCount).toBe(0);
    await closeExportMenu(page);
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'edge'
    );

    await firstNode.click();
    await page.getByRole('button', { name: 'Draw Edge' }).click();
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'draw');
    await expect(page.getByTestId('tool-mode-guidance')).toHaveText(
      /^Source \d+ → choose target$/
    );
    exportMenu = await openExportMenu(page);
    await expect(exportMenu.getByTestId('tool-mode-guidance')).toHaveCount(0);
    previewState = await getSvgPresentationState(
      page,
      await getPreviewSvgText(page)
    );
    expect(previewState.firstNode).toMatchObject({
      r: 22,
      strokeWidth: 2,
    });
    expect(previewState.edgeSelectionUnderlayCount).toBe(0);
    await closeExportMenu(page);
    await expect(graphCanvas(page)).toHaveAttribute('data-mode', 'draw');
    await expect(page.getByTestId('tool-mode-guidance')).toHaveText(
      /^Source \d+ → choose target$/
    );

    await page.getByTestId('tool-button-select').click();
    await firstNode.click();
    await graphNodes.nth(1).click({ modifiers: ['Shift'] });
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'selection'
    );
    await expect(
      graphCanvas(page).locator('[data-edge-selection-underlay-id]')
    ).toHaveCount(0);
    exportMenu = await openExportMenu(page);
    previewState = await getSvgPresentationState(
      page,
      await getPreviewSvgText(page)
    );
    expect(previewState.edgeSelectionUnderlayCount).toBe(0);
    await closeExportMenu(page);

    expect(errors).toEqual([]);
  });

  test('reviews only included export frames without changing the editor frame', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'bfs');

    const frameCounter = page.getByText(/^\d+ \/ \d+$/).first();
    const editorFrameBeforeReview = await frameCounter.textContent();
    const exportMenu = await openExportMenu(page);
    const frameList = exportMenu.getByTestId('export-preview-frame-list');
    const frameItems = frameList.locator(
      '[data-testid^="export-preview-frame-item-"]'
    );

    await expect(frameList).toBeVisible();
    await expect(
      exportMenu
        .getByTestId('export-preview-section')
        .getByTestId('export-preview-frame-list')
    ).toBeVisible();
    await expect(frameItems).toHaveCount(GRAPH_PRESETS.bfs.steps.length);
    await expect(exportMenu.getByLabel('Export start frame')).toHaveCount(0);
    await expect(exportMenu.getByLabel('Export end frame')).toHaveCount(0);
    await expect(
      exportMenu.getByTestId('export-preview-frame-item-0')
    ).toHaveAttribute('aria-current', 'true');
    const previewImage = await expectExportPreview(page);
    const firstFramePreviewUrl = await previewImage.getAttribute('src');

    await exportMenu.getByTestId('export-preview-frame-item-1').click();
    await expect(previewImage).toBeVisible();
    await expect(exportMenu.getByTestId('export-preview-status')).toHaveCount(
      0
    );
    await expect(
      exportMenu.getByTestId('export-preview-frame-item-1')
    ).toHaveAttribute('aria-current', 'true');
    await expect(
      exportMenu.getByTestId('export-preview-panel')
    ).toHaveAttribute('data-preview-frame-index', '1');
    await expectExportPreview(page);
    await expect
      .poll(() => previewImage.getAttribute('src'))
      .not.toBe(firstFramePreviewUrl);
    await expect(frameCounter).toHaveText(editorFrameBeforeReview);

    await exportMenu.getByRole('radio', { name: 'Selected' }).check();
    await expect(frameItems).toHaveCount(1);
    await expect(
      exportMenu.getByTestId('export-preview-frame-item-0')
    ).toBeVisible();

    await exportMenu.getByRole('radio', { name: 'Range' }).check();
    await expect(exportMenu.getByLabel('Export start frame')).toBeVisible();
    await expect(exportMenu.getByLabel('Export end frame')).toBeVisible();
    await exportMenu.getByLabel('Export start frame').click();
    await exportMenu.getByLabel('Export start frame').clear();
    await exportMenu.getByLabel('Export start frame').pressSequentially('2');
    await expect(exportMenu.getByLabel('Export start frame')).toHaveValue('2');
    await exportMenu.getByLabel('Export end frame').click();
    await exportMenu.getByLabel('Export end frame').clear();
    await exportMenu.getByLabel('Export end frame').pressSequentially('3');
    await expect(exportMenu.getByLabel('Export end frame')).toHaveValue('3');
    await expect(frameItems).toHaveCount(2);
    await expect(
      exportMenu.getByTestId('export-preview-frame-item-1')
    ).toBeVisible();
    await expect(
      exportMenu.getByTestId('export-preview-frame-item-2')
    ).toBeVisible();
    await expect(
      exportMenu.getByTestId('export-preview-frame-item-0')
    ).toHaveCount(0);
    await expect(frameCounter).toHaveText(editorFrameBeforeReview);

    expect(errors).toEqual([]);
  });

  test('typing a two-digit export end frame preserves the chosen start', async ({
    page,
  }) => {
    await page.goto('/');
    await choosePreset(page, 'dfs');
    await page.getByRole('button', { name: '+ Keyframe' }).click();
    const exportMenu = await openExportMenu(page);
    await exportMenu.getByRole('radio', { name: 'Range' }).check();
    const start = exportMenu.getByLabel('Export start frame');
    const end = exportMenu.getByLabel('Export end frame');
    await end.fill('9');
    await start.fill('4');
    await end.clear();
    await end.pressSequentially('10');
    await end.press('Tab');
    await expect(start).toHaveValue('4');
    await expect(end).toHaveValue('10');
    await expect(
      exportMenu.locator('[data-testid^="export-preview-frame-item-"]')
    ).toHaveCount(7);
  });

  test('exports the preview-selected frame and isolates capture from playback', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await choosePreset(page, 'dfs');
    await setRangeValue(page, 'Node size', 30);
    await expect(graphNodeCircles(page).first()).toHaveAttribute('r', '30');

    const frameCounter = page.getByTestId('timeline-frame-counter');
    await expect(frameCounter).toHaveText(
      `1 / ${GRAPH_PRESETS.dfs.steps.length}`
    );
    await page.getByRole('button', { name: 'Play timeline' }).click();
    await expect(
      page.getByRole('button', { name: 'Pause timeline' })
    ).toBeVisible();

    const editorFrameAtExportStart = await frameCounter.textContent();
    const exportMenu = await openExportMenu(page);
    await expect(
      page.getByRole('button', { name: 'Play timeline' })
    ).toBeVisible();
    await expect(frameCounter).toHaveText(editorFrameAtExportStart);

    await exportMenu.getByTestId('png-scale-select').selectOption('1');
    await exportMenu.getByTestId('image-framing-select').selectOption('slide');
    await exportMenu.getByTestId('export-preview-frame-item-2').click();
    await expect(
      exportMenu.getByTestId('export-preview-frame-item-2')
    ).toHaveAttribute('aria-current', 'true');
    await expect(
      exportMenu.getByTestId('export-preview-panel')
    ).toHaveAttribute('data-preview-frame-index', '2');
    await expect
      .poll(async () =>
        getSvgRootAttribute(
          await getPreviewSvgText(page),
          'data-export-frame-index'
        )
      )
      .toBe('2');

    const previewImage = await expectExportPreview(page);
    const previewSource = await previewImage.getAttribute('src');
    expect(previewSource).not.toBeNull();
    const previewSvgText = await getPreviewSvgText(page);
    expectSlideFramedSvg(previewSvgText);
    expect(previewSvgText).toContain('data-export-frame-index="2"');
    expect(previewSvgText).toContain('data-edge-path-id=');
    expect(previewSvgText).not.toContain('data-edge-arrowhead-id=');
    expect(previewSvgText).toContain('data-node-label-id=');
    expect(
      (await getSvgPresentationState(page, previewSvgText)).firstNode.r
    ).toBe(30);

    const captureSurface = page.getByTestId('export-capture-surface');
    const captureSvg = page.locator('#graph-studio-export-capture-svg');
    await expect(captureSurface).toHaveAttribute('inert', '');
    await expect(captureSvg).not.toHaveAttribute('tabindex', /.+/);
    await expect(captureSvg).not.toHaveAttribute(
      'data-frame-navigation-surface',
      /.+/
    );
    expect(
      await captureSvg.evaluate(svg => {
        svg.focus();
        return document.activeElement === svg;
      })
    ).toBe(false);
    for (let index = 0; index < 8; index += 1) {
      await page.keyboard.press('Tab');
      expect(
        await captureSurface.evaluate(surface =>
          surface.contains(document.activeElement)
        )
      ).toBe(false);
    }
    await captureSvg.evaluate(svg => {
      svg.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })
      );
    });
    await expect(frameCounter).toHaveText(editorFrameAtExportStart);

    await exportMenu.getByTestId('svg-export-button').focus();
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+Shift+z');
    await page.keyboard.press('Control+y');
    await expect(graphNodeCircles(page).first()).toHaveAttribute('r', '30');

    await setRangeValue(page, 'Node size', 42);
    await expect(graphNodeCircles(page).first()).toHaveAttribute('r', '42');
    expect(await getPreviewSvgText(page)).toBe(previewSvgText);
    expect(
      (await getSvgPresentationState(page, await getPreviewSvgText(page)))
        .firstNode.r
    ).toBe(30);
    for (const editorOnlyMarker of [
      'data-edge-hit-target-id=',
      'data-node-selection-ring-id=',
      'data-node-draw-source-ring-id=',
      'data-edge-selection-underlay-id=',
      'data-testid=',
      'data-frame-navigation-surface=',
      'data-mode=',
      'data-view-x=',
      'data-view-y=',
      'data-view-zoom=',
      'data-export-mode=',
      'data-export-capture-token=',
      'data-snap-enabled=',
      'graphstudio-grid-minor',
      'graphstudio-grid-major',
      'pointer-events=',
      'pointer-events:',
      'tabindex=',
      'cursor:',
      'touch-action:',
    ]) {
      expect(previewSvgText).not.toContain(editorOnlyMarker);
    }

    await page.waitForTimeout(850);
    await expect(frameCounter).toHaveText(editorFrameAtExportStart);

    const svgDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const svgPath = await svgDownload.path();
    expect(svgPath).not.toBeNull();
    const exportedSvgText = await fs.readFile(svgPath, 'utf8');
    expect(exportedSvgText).toBe(previewSvgText);
    expect(
      getSvgRootAttribute(exportedSvgText, 'data-export-frame-index')
    ).toBe('2');

    const pngDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('png-export-button'),
      filenamePattern: /\.png$/,
    });
    const pngPath = await pngDownload.path();
    expect(pngPath).not.toBeNull();
    const pngDataUrl = `data:image/png;base64,${(
      await fs.readFile(pngPath)
    ).toString('base64')}`;
    expect(await getRasterPixelHash(page, pngDataUrl)).toEqual(
      await getRasterPixelHash(page, previewSource)
    );
    await expect(frameCounter).toHaveText(editorFrameAtExportStart);

    await closeExportMenu(page);
    await expect(frameCounter).toHaveText(editorFrameAtExportStart);
    await page.keyboard.press('Control+z');
    await expect(graphNodeCircles(page).first()).toHaveAttribute('r', '30');
    await expect(page.locator('#graph-studio-export-capture-svg')).toHaveCount(
      0
    );
    await expect(page.locator('#unavailable-export-capture-svg')).toHaveCount(
      0
    );
    expect(errors).toEqual([]);
  });

  test('recovers export controls and capture DOM after a missing-canvas failure', async ({
    page,
  }) => {
    const developerErrors = [];
    page.on('console', message => {
      if (message.type() === 'error') developerErrors.push(message.text());
    });

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    let exportMenu = await openExportMenu(page);
    await expectExportPreview(page);
    await expect(exportMenu.getByTestId('svg-export-button')).toBeEnabled();
    await page.evaluate(() => {
      document
        .getElementById('graph-studio-export-capture-svg')
        ?.setAttribute('id', 'unavailable-export-capture-svg');
    });
    await exportMenu.getByTestId('svg-export-button').click();
    await expect(page.getByText(/SVG export error:/)).toContainText(
      'did not become ready'
    );

    await closeExportMenu(page);
    await expect(page.locator('#graph-studio-export-capture-svg')).toHaveCount(
      0
    );
    await expect(page.locator('#unavailable-export-capture-svg')).toHaveCount(
      0
    );
    exportMenu = await openExportMenu(page);
    await expectExportPreview(page);
    await expect(exportMenu.getByTestId('svg-export-button')).toBeEnabled();
    await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    await expect(page.getByText('SVG exported')).toBeVisible();
    expect(
      developerErrors.some(message => message.includes('did not become ready'))
    ).toBe(true);
  });

  for (const surface of ['encoder input', 'decoded MP4']) {
    test(`matches the reviewed editor pixels in the ${surface}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 1000 });
      await page.emulateMedia({ colorScheme: 'light' });
      await page.goto('/');
      const decoded = surface === 'decoded MP4';
      if (decoded) {
        const support = await page.evaluate(async () =>
          window.VideoEncoder?.isConfigSupported({
            codec: 'avc1.42E01F',
            width: 1280,
            height: 720,
            avc: { format: 'avc' },
            bitrate: 5_000_000,
            framerate: 30,
          })
        );
        test.skip(
          !support?.supported,
          'Chromium AVC VideoEncoder is unavailable'
        );
      } else {
        // Exercise the exact pixels sent to WebCodecs on CI without an AVC encoder.
        await page.evaluate(() => {
          window.VideoEncoder = class {
            configure() {}
            encode(frame) {
              const canvas = document.createElement('canvas');
              canvas.width = frame.displayWidth;
              canvas.height = frame.displayHeight;
              canvas.getContext('2d').drawImage(frame, 0, 0);
              window.reviewedEncoderInput = canvas.toDataURL();
              throw new Error('Captured encoder input');
            }
            close() {}
          };
        });
      }

      const editor = graphCanvas(page);
      const { width, height } = await getRequiredBox(editor);
      const viewState = { x: -150, y: 30, zoom: 1.6 };
      const at = (id, color, screenX, screenY) => ({
        id,
        label: id,
        color,
        x: (screenX - viewState.x) / viewState.zoom,
        y: (screenY - viewState.y) / viewState.zoom,
      });
      const project = {
        ...pastedProject,
        graph: {
          nodes: [
            at('A', '#2563eb', width * 0.3, height * 0.32),
            at('B', '#16a34a', width * 0.72, height * 0.54),
            at('C', '#db2777', -65, height * 0.43),
          ],
          edges: [{ id: 'AB', from: 'A', to: 'B', label: '5' }],
        },
        timeline: {
          currentFrame: 0,
          steps: [
            {
              id: 'focus',
              durationMs: 100,
              description: 'Inspect A and B',
              captionVisible: true,
            },
          ],
        },
        settings: {
          ...pastedProject.settings,
          viewState,
          lockCanvas: true,
          showLegend: false,
          showGrid: false,
          captionOverlay: {
            enabled: true,
            position: { x: 0.42, y: 0.86 },
            style: 'dark',
            fontSize: 22,
          },
        },
      };
      await openImportMenu(page);
      await page.getByTestId('project-import-input').setInputFiles({
        name: 'camera.graphviz.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(project)),
      });
      await expect(page.getByText('Project imported')).toBeVisible();
      await expect(editor).toHaveAttribute('data-view-zoom', '1.6');
      await expect(editor).toHaveAttribute('data-view-x', '-150');
      await expect(page.getByTestId('frame-caption-overlay')).toContainText(
        'Inspect A and B'
      );

      const crop = await getRequiredBox(editor);
      const hidden = await getRequiredBox(
        editor.locator('circle[fill="#db2777" i]')
      );
      const horizontalPadding = (crop.height * (16 / 9) - crop.width) / 2;
      // C would be visible inside the left padding if video removed the editor's clip.
      expect(hidden.x + hidden.width).toBeLessThan(crop.x);
      expect(hidden.x).toBeGreaterThan(crop.x - horizontalPadding);
      const screenshot = await editor.screenshot({
        scale: 'css',
        style:
          '[data-testid="graph-studio-status"] { visibility: hidden !important; }',
      });
      const menu = await openExportMenu(page);
      await menu.getByRole('radio', { name: 'Selected' }).check();
      await menu.getByRole('button', { name: 'Export MP4' }).click();
      const submit = page.getByRole('button', { name: 'Export', exact: true });
      let frame;
      if (decoded) {
        const download = await expectDownloadFrom({
          page,
          locator: submit,
          filenamePattern: /\.mp4$/,
        });
        frame = `data:video/mp4;base64,${(await fs.readFile(await download.path())).toString('base64')}`;
      } else {
        await submit.click();
        await expect(
          page.getByText('Export failed: Captured encoder input')
        ).toBeVisible();
        frame = await page.evaluate(() => window.reviewedEncoderInput);
      }
      const pixels = await page.evaluate(compareCameraPixels, {
        screenshot: `data:image/png;base64,${screenshot.toString('base64')}`,
        frame,
        decoded,
      });
      expect(pixels.size).toEqual([1280, 720]);
      for (const [name, count] of Object.entries(pixels.counts)) {
        expect(count.expected, name).toBeGreaterThan(100);
        expect(
          count.overlap / (count.expected + count.actual - count.overlap),
          name
        ).toBeGreaterThan(0.87);
      }
      expect(pixels.offscreenColor).toBe(0);
      expect(pixels.inkInPadding).toBe(0);
    });
  }

  test('exports a playable MP4 when AVC chunks omit duration', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    const supportsAvc = await page.evaluate(async () => {
      if (typeof VideoEncoder === 'undefined') return false;
      try {
        const result = await VideoEncoder.isConfigSupported({
          codec: 'avc1.42E01F',
          width: 1280,
          height: 720,
          avc: { format: 'avc' },
          bitrate: 5_000_000,
          framerate: 30,
        });
        return result.supported;
      } catch {
        return false;
      }
    });
    test.skip(!supportsAvc, 'Chromium AVC VideoEncoder is unavailable');
    await page.evaluate(() => {
      window.VideoEncoder = class extends VideoEncoder {
        constructor({ output, error }) {
          super({
            error,
            output(chunk, metadata) {
              const data = new Uint8Array(chunk.byteLength);
              chunk.copyTo(data);
              output(
                new EncodedVideoChunk({
                  data,
                  type: chunk.type,
                  timestamp: chunk.timestamp,
                }),
                metadata
              );
            },
          });
        }

        async flush() {
          await new Promise(resolve => window.setTimeout(resolve, 650));
          return super.flush();
        }
      };
    });

    await choosePreset(page, 'bfs');
    const frameCounter = page.getByTestId('timeline-frame-counter');
    await expect(frameCounter).toHaveText(
      `1 / ${GRAPH_PRESETS.bfs.steps.length}`
    );
    await commitInputValue(page.getByTestId('frame-duration-input'), 80);
    await page.getByRole('button', { name: 'Play timeline' }).click();
    await expect(
      page.getByRole('button', { name: 'Pause timeline' })
    ).toBeVisible();

    const exportMenu = await openExportMenu(page);
    await expect(
      page.getByRole('button', { name: 'Play timeline' })
    ).toBeVisible();
    const editorFrameAtExportStart = await frameCounter.textContent();
    const selectedDurationMs = Number(
      await page.getByTestId('frame-duration-input').inputValue()
    );
    await exportMenu.getByRole('radio', { name: 'Selected' }).check();
    await exportMenu.getByRole('button', { name: 'Export MP4' }).click();
    await expect(page.getByText('Export MP4 Video')).toBeVisible();
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    await expect(page.getByText('Exporting video...')).toBeVisible();
    const playButton = page.getByTestId('timeline-playback-button');
    await expect(playButton).toBeDisabled();
    await expect(playButton).toHaveAttribute(
      'title',
      'Playback is unavailable while exporting.'
    );
    await playButton.evaluate(button => {
      button.disabled = false;
      button.click();
      button.disabled = true;
    });
    await page.waitForTimeout(250);
    await expect(frameCounter).toHaveText(editorFrameAtExportStart);
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('graph-export.mp4');
    const videoPath = await download.path();
    expect(videoPath).not.toBeNull();
    const media = await page.evaluate(
      async base64 => {
        const video = document.createElement('video');
        video.preload = 'auto';
        await new Promise((resolve, reject) => {
          video.onloadeddata = resolve;
          video.onerror = () => reject(new Error(video.error.message));
          video.src = `data:video/mp4;base64,${base64}`;
        });
        return {
          width: video.videoWidth,
          height: video.videoHeight,
          duration: video.duration,
        };
      },
      (await fs.readFile(videoPath)).toString('base64')
    );
    expect(media.width).toBe(1280);
    expect(media.height).toBe(720);
    expect(media.duration).toBeCloseTo(
      Math.round((selectedDurationMs * 30) / 1000) / 30,
      3
    );
    await expect(page.getByText('Video exported successfully')).toBeVisible();
    await expect(frameCounter).toHaveText(editorFrameAtExportStart);
    await expect(playButton).toBeEnabled();
    await expect(playButton).toHaveAttribute('aria-label', 'Play timeline');
    await expect(page.locator('#graph-studio-export-capture-svg')).toHaveCount(
      0
    );
    expect(errors).toEqual([]);
  });

  test('MP4 failure leaves playback stopped and unlocks its controls', async ({
    page,
  }) => {
    const developerErrors = [];
    page.on('console', message => {
      if (message.type() === 'error') developerErrors.push(message.text());
    });

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    const supportsAvc = await page.evaluate(async () => {
      if (typeof VideoEncoder === 'undefined') return false;
      try {
        const result = await VideoEncoder.isConfigSupported({
          codec: 'avc1.42E01F',
          width: 1280,
          height: 720,
          avc: { format: 'avc' },
          bitrate: 5_000_000,
          framerate: 30,
        });
        return result.supported;
      } catch {
        return false;
      }
    });
    test.skip(!supportsAvc, 'Chromium AVC VideoEncoder is unavailable');
    await page.evaluate(() => {
      Object.defineProperty(VideoEncoder.prototype, 'flush', {
        configurable: true,
        value: async function injectedFailure() {
          await new Promise(resolve => window.setTimeout(resolve, 650));
          throw new Error('Injected MP4 flush failure');
        },
      });
    });

    await choosePreset(page, 'bfs');
    const frameCounter = page.getByTestId('timeline-frame-counter');
    await page.getByRole('button', { name: 'Play timeline' }).click();
    await expect(
      page.getByRole('button', { name: 'Pause timeline' })
    ).toBeVisible();
    const exportMenu = await openExportMenu(page);
    const editorFrameAtExportStart = await frameCounter.textContent();
    await exportMenu.getByRole('radio', { name: 'Selected' }).check();
    await exportMenu.getByRole('button', { name: 'Export MP4' }).click();
    await page.getByRole('button', { name: 'Export', exact: true }).click();

    const playButton = page.getByTestId('timeline-playback-button');
    await expect(playButton).toBeDisabled();
    await playButton.evaluate(button => {
      button.disabled = false;
      button.click();
      button.disabled = true;
    });
    await page.waitForTimeout(250);
    await expect(frameCounter).toHaveText(editorFrameAtExportStart);
    await expect(
      page.getByText('Export failed: Injected MP4 flush failure')
    ).toBeVisible();
    await expect(playButton).toBeEnabled();
    await expect(playButton).toHaveAttribute('aria-label', 'Play timeline');
    await expect(frameCounter).toHaveText(editorFrameAtExportStart);
    await expect(page.locator('#graph-studio-export-capture-svg')).toHaveCount(
      0
    );
    expect(
      developerErrors.some(message =>
        message.includes('Injected MP4 flush failure')
      )
    ).toBe(true);
  });

  test('MP4 export rejects an AVC stream with no decoder configuration record', async ({
    page,
  }) => {
    const pageErrors = [];
    const downloads = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('download', download =>
      downloads.push(download.suggestedFilename())
    );
    await page.addInitScript(() => {
      window.VideoEncoder = class {
        constructor({ output }) {
          this.output = output;
        }
        static async isConfigSupported(config) {
          return { supported: true, config };
        }
        configure() {
          this.state = 'configured';
        }
        encode(frame, { keyFrame }) {
          const chunk = new EncodedVideoChunk({
            type: keyFrame ? 'key' : 'delta',
            timestamp: frame.timestamp,
            duration: 33333,
            data: new Uint8Array([0, 0, 0, 1, keyFrame ? 0x65 : 0x41]),
          });
          const metadata = keyFrame
            ? { decoderConfig: { codec: 'avc1.42E01F' } }
            : {};
          // Native output callbacks run separately from the call to encode().
          queueMicrotask(() => this.output(chunk, metadata));
        }
        async flush() {}
        close() {
          this.state = 'closed';
        }
      };
    });
    await page.goto('/');
    const exportMenu = await openExportMenu(page);
    await exportMenu.getByRole('radio', { name: 'Selected' }).check();
    await exportMenu.getByRole('button', { name: 'Export MP4' }).click();
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    await expect(page.getByText(/Export failed: .*AVC.*config/i)).toBeVisible();
    await expect(page.getByTestId('timeline-playback-button')).toBeEnabled();
    await expect(page.locator('#graph-studio-export-capture-svg')).toHaveCount(
      0
    );
    expect(pageErrors).toEqual([]);
    expect(downloads).toEqual([]);
  });

  test('imports valid pasted project JSON', async ({ page }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    await commitInputValue(page.getByLabel('Zoom percent'), 250);

    await openImportMenu(page);
    await page.getByTestId('project-paste-json-button').click();
    const modal = page.getByTestId('project-json-paste-modal');
    await expect(modal).toBeVisible();
    await expect(modal.getByText('Import Project JSON')).toBeVisible();

    await page
      .getByTestId('project-json-paste-textarea')
      .fill(JSON.stringify(pastedProject));
    await page.getByTestId('project-json-paste-submit').click();

    await expect(modal).toBeHidden();
    await expect(page.getByText('Project imported')).toBeVisible();
    await expect(graphCanvas(page)).toBeVisible();
    await expect(
      page.getByPlaceholder('Describe what happens on this frame...')
    ).toHaveValue('Pasted JSON import test');
    await expect(
      graphCanvas(page).locator('text').filter({ hasText: 'Pasted A' })
    ).toBeVisible();
    await expect(page.getByLabel('Show caption')).toBeChecked();
    await expect(
      page.getByRole('checkbox', { name: 'Lock View' })
    ).toBeChecked();
    await expect(page.getByLabel('Show Grid')).toBeChecked();
    await expect(page.getByLabel('Snap to Grid')).toBeChecked();
    await expect(page.getByLabel('Caption Style')).toHaveValue('subtle');
    await expect(page.getByLabel('Caption Size', { exact: true })).toHaveCount(
      0
    );
    await expect(page.getByLabel('Caption Font Size')).toHaveValue('12');
    await expect(page.getByTestId('frame-caption-overlay')).toContainText(
      'Pasted JSON import test'
    );
    await expect(page.getByTestId('frame-caption-overlay')).toHaveAttribute(
      'data-caption-style',
      'subtle'
    );
    await expect(page.getByTestId('frame-caption-overlay')).toHaveAttribute(
      'data-caption-size',
      'medium'
    );
    await expect(page.getByTestId('frame-caption-overlay')).toHaveAttribute(
      'data-caption-font-size',
      '12'
    );
    await expect
      .poll(async () => {
        const bounds = await getRenderedContentViewportBounds(page);
        return Boolean(
          bounds &&
          bounds.left >= 20 &&
          bounds.top >= 20 &&
          bounds.right <= bounds.viewportWidth - 20 &&
          bounds.bottom <= bounds.viewportHeight - 20
        );
      })
      .toBe(true);
    expect(
      Number(await graphCanvas(page).getAttribute('data-view-zoom'))
    ).toBeLessThanOrEqual(1);
    await expect(page.getByTestId('frame-caption-overlay')).toHaveAttribute(
      'data-caption-position-x',
      '0.2'
    );
    await expect(page.getByTestId('frame-caption-overlay')).toHaveAttribute(
      'data-caption-position-y',
      '0.7'
    );

    const exportMenu = await openExportMenu(page);
    const projectDownload = await expectDownloadFrom({
      page,
      locator: exportMenu.getByTestId('project-export-button'),
      filenamePattern: /\.graphviz\.json$/,
    });
    const exportedProject = await readJsonDownload(projectDownload);
    expect(exportedProject.settings.captionOverlay.enabled).toBe(false);
    expect(exportedProject.settings.captionOverlay.fontSize).toBe(12);
    expect(exportedProject.settings.globalSettings.nodeLabelFontSize).toBe(13);
    expect(exportedProject.settings.globalSettings.edgeLabelFontSize).toBe(16);
    expect(exportedProject.timeline.steps[0].captionVisible).toBe(true);
    expect(exportedProject.timeline.steps[0]).not.toHaveProperty('showCaption');
    await closeExportMenu(page);

    expect(errors).toEqual([]);
  });

  test('keeps pasted project JSON errors inside the modal', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();
    const originalDescription = await page
      .getByPlaceholder('Describe what happens on this frame...')
      .inputValue();

    await openImportMenu(page);
    await page.getByTestId('project-paste-json-button').click();
    const modal = page.getByTestId('project-json-paste-modal');
    const textarea = page.getByTestId('project-json-paste-textarea');
    await expect(modal).toBeVisible();

    await page.getByTestId('project-json-paste-submit').click();
    await expect(
      modal.getByText(
        'Project import error: Paste project JSON before importing.'
      )
    ).toBeVisible();

    await textarea.fill('{ bad json');
    await expect(modal.getByRole('alert')).toBeHidden();
    await page.getByTestId('project-json-paste-submit').click();

    await expect(modal).toBeVisible();
    await expect(
      modal.getByText('Project import error: Invalid JSON')
    ).toBeVisible();
    await expect(page.getByTestId('graph-studio-status')).toBeVisible();
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'Project import error: Invalid JSON'
    );
    await page.waitForTimeout(4200);
    await expect(page.getByTestId('graph-studio-status')).toHaveText(
      'Project import error: Invalid JSON'
    );
    await expect(graphCanvas(page)).toBeVisible();
    await expect(
      page.getByPlaceholder('Describe what happens on this frame...')
    ).toHaveValue(originalDescription);

    await modal.getByRole('button', { name: 'Cancel' }).click();
    await openImportMenu(page);
    await page.getByTestId('project-paste-json-button').click();
    await expect(textarea).toHaveValue('');
    await expect(modal.getByRole('alert')).toBeHidden();

    expect(errors).toEqual([]);
  });

  test('supports editable legend preview and project round trip', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    const legendControls = page.getByTestId('custom-legend-controls');
    const legendToggle = page.getByRole('checkbox', { name: /^Legend$/ });
    const legendTitle = page.getByTestId('custom-legend-title-input');
    const legendPosition = page.getByTestId('custom-legend-position-select');
    const legendPreview = page.getByTestId('custom-export-legend');

    await expect(legendControls).toBeVisible();
    await expect(page.getByTestId('custom-legend-editor')).toBeHidden();
    await expect(legendToggle).not.toBeChecked();
    await expect(legendPreview).toBeHidden();

    await expandLegendEditor(page);
    await page.getByLabel('Enable Legend').check();
    await expect(legendPreview).toBeVisible();
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Legend' })
    ).toBeVisible();

    await legendTitle.fill('Traversal Key');
    await page.getByTestId('custom-legend-mode-select').selectOption('custom');
    await page.getByTestId('custom-legend-add-entry').click();
    await page.getByTestId('custom-legend-entry-group-0').fill('hi');
    await page.getByTestId('custom-legend-entry-label-0').fill('Frontier');
    await page.getByTestId('custom-legend-entry-kind-0').selectOption('edge');
    await page.getByTestId('custom-legend-entry-color-0').fill('#f59e0b');
    await page.getByTestId('custom-legend-move-down-0').click();
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Traversal Key' })
    ).toBeVisible();
    await expect(
      legendPreview.locator('text').filter({ hasText: 'Frontier' })
    ).toBeVisible();
    await expect(legendPreview.getByText('hi', { exact: true })).toBeVisible();
    await expect(
      legendPreview.locator('line[stroke="#f59e0b"]')
    ).toHaveAttribute('stroke', '#f59e0b');

    await closeLegendEditor(page);
    const draggedPosition = await dragLegend(page);
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      ''
    );
    expect(
      await legendPreview.evaluate(
        element => getComputedStyle(element).userSelect
      )
    ).toBe('none');
    expect(draggedPosition.x).toBeGreaterThanOrEqual(0);
    expect(draggedPosition.x).toBeLessThanOrEqual(1);
    expect(draggedPosition.y).toBeGreaterThanOrEqual(0);
    expect(draggedPosition.y).toBeLessThanOrEqual(1);
    await expandLegendEditor(page);
    await expect(legendPosition).toHaveValue('custom');
    await expect(
      page.getByText('Drag the legend on the canvas to place it.')
    ).toBeVisible();
    await closeLegendEditor(page);

    await openExportMenu(page);
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('project-export-button').click();
    const download = await downloadPromise;
    const downloadPath = await download.path();
    const exportedProject = JSON.parse(await fs.readFile(downloadPath, 'utf8'));
    expect(exportedProject.settings).not.toHaveProperty('showLegend');
    expect(exportedProject.settings.customLegend).toMatchObject({
      enabled: true,
      title: 'Traversal Key',
      position: 'custom',
    });
    expect(exportedProject.settings.customLegend.customPosition.x).toBeCloseTo(
      draggedPosition.x,
      5
    );
    expect(exportedProject.settings.customLegend.customPosition.y).toBeCloseTo(
      draggedPosition.y,
      5
    );
    expect(exportedProject.settings.customLegend.entries[1]).toEqual({
      group: 'hi',
      kind: 'edge',
      label: 'Frontier',
      color: '#f59e0b',
    });
    await closeExportMenu(page);

    await legendToggle.uncheck();
    await expandLegendEditor(page);
    await legendTitle.fill('Temporary');
    await legendPosition.selectOption('bottom-right');
    await expect(legendPreview).toBeHidden();

    await closeLegendEditor(page);
    await openImportMenu(page);
    await page.getByTestId('project-import-input').setInputFiles(downloadPath);
    await expect(page.getByText('Project imported')).toBeVisible();
    await expandLegendEditor(page);
    await expect(legendToggle).toBeChecked();
    await expect(legendTitle).toHaveValue('Traversal Key');
    await expect(legendPosition).toHaveValue('custom');
    await expect(page.getByTestId('custom-legend-entry-group-1')).toHaveValue(
      'hi'
    );
    await expect(page.getByTestId('custom-legend-entry-label-1')).toHaveValue(
      'Frontier'
    );
    await expect(page.getByTestId('custom-legend-entry-kind-1')).toHaveValue(
      'edge'
    );
    await expect(page.getByTestId('custom-legend-entry-color-1')).toHaveValue(
      '#f59e0b'
    );
    await expect(legendPreview).toBeVisible();
    await expect(legendPreview).toHaveAttribute('transform', /translate\(/);
    expect(
      Number(await legendPreview.getAttribute('data-custom-position-x'))
    ).toBeCloseTo(draggedPosition.x, 5);
    expect(
      Number(await legendPreview.getAttribute('data-custom-position-y'))
    ).toBeCloseTo(draggedPosition.y, 5);

    expect(errors).toEqual([]);
  });

  test('imports and renders a directed self-loop edge', async ({ page }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.addInitScript(() => {
      window.localStorage.setItem('theme', 'light');
    });
    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    await openImportMenu(page);
    await page
      .getByTestId('project-import-input')
      .setInputFiles(fixturePath('self-loop-project.graphviz.json'));
    await expect(page.getByText('Project imported')).toBeVisible();
    await expect(graphCanvas(page)).toBeVisible();
    await expect(
      page.getByRole('checkbox', { name: /^Legend$/ })
    ).not.toBeChecked();
    await expect(page.getByTestId('custom-export-legend')).toBeHidden();

    const selfLoopEdge = graphCanvas(page).locator(
      '[data-edge-path-id="loop"]'
    );
    const selfLoopArrowhead = graphCanvas(page).locator(
      '[data-edge-arrowhead-id="loop"]'
    );
    await expect(selfLoopEdge).toHaveCount(1);
    await expect(selfLoopEdge.first()).toBeVisible();
    await expect(selfLoopEdge.first()).toHaveAttribute('stroke', '#64748b');
    await expect(selfLoopEdge.first()).not.toHaveAttribute('marker-end', /./);
    await expect(selfLoopArrowhead).toBeVisible();
    await expect(selfLoopArrowhead).toHaveAttribute('fill', '#64748b');
    const selfLoopLabel = graphCanvas(page).locator(
      '[data-edge-label-id="loop"]'
    );
    const selfLoopLabelText = selfLoopLabel.locator(
      '[data-edge-label-text="true"]'
    );
    const canvasBackground = graphCanvas(page).locator(
      '[data-graph-canvas-background="true"]'
    );
    await expect(selfLoopLabelText).toBeVisible();
    await expect(selfLoopLabelText).toHaveText('loop');
    await expect(selfLoopLabelText).toHaveAttribute('font-size', '16');
    await expect(selfLoopLabelText).toHaveAttribute('fill', '#0F172A');
    await expect(selfLoopLabelText).toHaveAttribute('stroke', 'none');
    await expect(selfLoopLabel).toHaveAttribute('pointer-events', 'none');
    await expect(selfLoopLabel).toHaveAttribute(
      'data-edge-label-theme',
      'light'
    );
    await expect(selfLoopLabel.locator('[data-edge-label-halo]')).toHaveCount(
      0
    );
    await expect(selfLoopLabel.locator('rect')).toHaveCount(0);
    await expect(selfLoopLabelText).toHaveCSS('user-select', 'none');
    await expect(canvasBackground).toHaveAttribute('fill', '#FFFFFF');

    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(selfLoopLabel).toHaveAttribute(
      'data-edge-label-theme',
      'dark'
    );
    await expect(selfLoopLabelText).toHaveAttribute('fill', '#F8FAFC');
    await expect(selfLoopLabel.locator('[data-edge-label-halo]')).toHaveCount(
      0
    );
    await expect(canvasBackground).toHaveAttribute('fill', '#121212');

    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    await expect(selfLoopLabel).toHaveAttribute(
      'data-edge-label-theme',
      'light'
    );
    await expect(selfLoopLabelText).toHaveAttribute('fill', '#0F172A');
    await expect(selfLoopLabel.locator('[data-edge-label-halo]')).toHaveCount(
      0
    );
    await expect(canvasBackground).toHaveAttribute('fill', '#FFFFFF');

    await page.getByText('Frame 2').click();
    await expect(selfLoopEdge.first()).toHaveAttribute('stroke', '#f59e0b');
    await expect(selfLoopArrowhead).toHaveAttribute('fill', '#f59e0b');

    await page.getByRole('button', { name: 'Script Mode' }).click();
    await page.locator('[data-testid="script-modal"] textarea').fill(`
api.edge('loop', '#3b82f6');
`);
    await page.getByRole('button', { name: 'Generate timeline' }).click();
    await expect(page.getByText('Script Mode (Trace Recorder)')).toBeHidden();
    await page.getByText('Frame 2').click();
    await expect(selfLoopEdge.first()).toHaveAttribute('stroke', /#3b82f6/i);

    const edgeHitTarget = graphCanvas(page)
      .locator('path[stroke="rgba(0,0,0,0)"]')
      .first();
    await edgeHitTarget.dispatchEvent('click');
    await expect(
      propertyPanel(page).getByText('Edge properties')
    ).toBeVisible();

    await openExportMenu(page);
    const svgDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const svgPath = await svgDownload.path();
    expect(svgPath).not.toBeNull();
    const exportedSvg = await fs.readFile(svgPath, 'utf8');
    expect(exportedSvg).toContain('data-edge-label-text="true"');
    expect(exportedSvg).not.toContain('data-edge-label-halo');
    expect(exportedSvg).toContain('font-size="16"');
    expect(exportedSvg).toContain('>loop</text>');

    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('project-export-button').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/\.graphviz\.json$/);

    expect(errors).toEqual([]);
  });

  test('separates parallel and opposite-direction edges across routing modes and SVG export', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    await openImportMenu(page);
    await page
      .getByTestId('project-import-input')
      .setInputFiles(fixturePath('parallel-edges-project.graphviz.json'));
    await expect(page.getByText('Project imported')).toBeVisible();
    await expect(page.getByLabel('Edge routing')).toHaveValue('straight');

    const edgePaths = graphCanvas(page).locator('[data-edge-path-id]');
    const edgeLabels = graphCanvas(page).locator('[data-edge-label-id]');
    await expect(edgePaths).toHaveCount(7);
    await expect(edgeLabels).toHaveCount(7);
    await expectDirectedEdgesAnchored(page);

    const getPathMap = () =>
      edgePaths.evaluateAll(paths =>
        Object.fromEntries(
          paths.map(path => [
            path.getAttribute('data-edge-path-id'),
            path.getAttribute('d'),
          ])
        )
      );
    const getLabelPositions = () =>
      edgeLabels.evaluateAll(labels =>
        labels.map(label => {
          const text = label.querySelector('[data-edge-label-text="true"]');
          return `${text?.getAttribute('x')},${text?.getAttribute('y')}`;
        })
      );

    const straightPaths = await getPathMap();
    expect(new Set(Object.values(straightPaths)).size).toBe(7);
    expect(straightPaths['forward-1']).not.toBe(straightPaths['forward-2']);
    expect(straightPaths['forward-2']).not.toBe(straightPaths['forward-3']);
    expect(straightPaths['reverse-1']).not.toBe(straightPaths['reverse-2']);
    expect(straightPaths['forward-3']).not.toBe(straightPaths['reverse-1']);
    expect(new Set(await getLabelPositions()).size).toBe(7);

    for (const edgeId of ['forward-3', 'reverse-1']) {
      await graphCanvas(page)
        .locator(`[data-edge-hit-target-id="${edgeId}"]`)
        .dispatchEvent('click');
      await expect(
        propertyPanel(page).getByText('Edge properties')
      ).toBeVisible();
      await expect(
        graphCanvas(page).locator(`[data-edge-arrowhead-id="${edgeId}"]`)
      ).toBeVisible();
    }

    await page.keyboard.press('Escape');
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await page.getByText('Frame 2').click();
    await expect.poll(getPathMap).toEqual(straightPaths);

    await page.getByLabel('Edge routing').selectOption('bezier');
    const curvedPaths = await getPathMap();
    expect(new Set(Object.values(curvedPaths)).size).toBe(7);
    expect(curvedPaths).not.toEqual(straightPaths);
    expect(new Set(await getLabelPositions()).size).toBe(7);
    await expectDirectedEdgesAnchored(page);

    await openExportMenu(page);
    const svgDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const svgPath = await svgDownload.path();
    expect(svgPath).not.toBeNull();
    const exportedSvg = await fs.readFile(svgPath, 'utf8');
    const exportedEdgeTags =
      exportedSvg.match(/<path\b[^>]*data-edge-path-id="[^"]+"[^>]*>/g) ?? [];
    const exportedPathData = exportedEdgeTags
      .map(tag => tag.match(/\bd="([^"]+)"/)?.[1])
      .filter(Boolean);
    expect(exportedEdgeTags).toHaveLength(7);
    expect(new Set(exportedPathData).size).toBe(7);
    const exportedArrowheadTags =
      exportedSvg.match(
        /<polygon\b[^>]*data-edge-arrowhead-id="[^"]+"[^>]*>/g
      ) ?? [];
    expect(exportedArrowheadTags).toHaveLength(7);
    expect(exportedEdgeTags.some(tag => tag.includes('marker-end='))).toBe(
      false
    );
    expect(exportedSvg).toContain('data-edge-arrowhead-id="forward-1"');
    expect(exportedSvg).toContain('data-edge-arrowhead-id="reverse-1"');
    expect(exportedSvg).toContain('data-edge-label-id="forward-1"');
    expect(exportedSvg).toContain('data-edge-label-id="reverse-1"');

    expect(errors).toEqual([]);
  });

  test('keeps angled and irregular parallel-edge fans separated', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    await openImportMenu(page);
    await page
      .getByTestId('project-import-input')
      .setInputFiles(
        fixturePath('angled-parallel-edges-project.graphviz.json')
      );
    await expect(page.getByText('Project imported')).toBeVisible();

    const getPathData = paths =>
      paths.evaluateAll(items => items.map(path => path.getAttribute('d')));
    const getEndpoints = paths =>
      paths.evaluateAll(items =>
        items.map(path => {
          const values = (
            path.getAttribute('d')?.match(/-?\d+(?:\.\d+)?/g) ?? []
          ).map(Number);
          return `${values.at(-2)?.toFixed(3)},${values.at(-1)?.toFixed(3)}`;
        })
      );
    const pairCases = [
      { prefix: 'steep-', count: 7 },
      { prefix: 'shallow-', count: 4 },
      { prefix: 'vertical-', count: 6 },
    ];
    const singlePaths = graphCanvas(page).locator(
      '[data-edge-path-id^="single-"]'
    );
    const singleLabels = graphCanvas(page).locator(
      '[data-edge-label-id^="single-"]'
    );

    const straightPathData = {};
    for (const { prefix, count } of pairCases) {
      const paths = graphCanvas(page).locator(
        `[data-edge-path-id^="${prefix}"]`
      );
      const labels = graphCanvas(page).locator(
        `[data-edge-label-id^="${prefix}"]`
      );
      await expect(paths).toHaveCount(count);
      await expect(labels).toHaveCount(count);
      const pathData = await getPathData(paths);
      expect(new Set(pathData).size).toBe(count);
      straightPathData[prefix] = pathData;
    }
    await expect(singlePaths).toHaveCount(4);
    await expect(singleLabels).toHaveCount(4);
    const straightSinglePathData = await getPathData(singlePaths);
    expect(straightSinglePathData.every(path => path.includes(' L '))).toBe(
      true
    );
    expect(straightSinglePathData.every(path => !path.includes(' C '))).toBe(
      true
    );
    expect(new Set(straightSinglePathData).size).toBe(4);

    for (const { prefix, count } of [
      { prefix: 'steep-f', count: 5 },
      { prefix: 'steep-r', count: 2 },
      { prefix: 'shallow-f', count: 4 },
      { prefix: 'vertical-f', count: 3 },
      { prefix: 'vertical-r', count: 3 },
    ]) {
      const endpoints = await getEndpoints(
        graphCanvas(page).locator(`[data-edge-path-id^="${prefix}"]`)
      );
      expect(new Set(endpoints).size).toBe(count);
    }
    await expectDirectedEdgesAnchored(page);

    await page.getByLabel('Edge routing').selectOption('bezier');
    for (const { prefix, count } of pairCases) {
      const paths = graphCanvas(page).locator(
        `[data-edge-path-id^="${prefix}"]`
      );
      await expect
        .poll(async () => JSON.stringify(await getPathData(paths)))
        .not.toBe(JSON.stringify(straightPathData[prefix]));
      expect(new Set(await getPathData(paths)).size).toBe(count);
    }
    await expect
      .poll(async () => JSON.stringify(await getPathData(singlePaths)))
      .not.toBe(JSON.stringify(straightSinglePathData));
    const curvedSinglePathData = await getPathData(singlePaths);
    expect(curvedSinglePathData.every(path => path.includes(' C '))).toBe(true);
    expect(new Set(curvedSinglePathData).size).toBe(4);
    await expectDirectedEdgesAnchored(page);

    expect(errors).toEqual([]);
  });

  test('keeps directed arrowheads bound to effective edge stroke colors', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    await choosePreset(page, 'dijkstra');

    const directedEdge = graphCanvas(page).locator('[data-edge-path-id="e0"]');
    const arrowhead = graphCanvas(page).locator(
      '[data-edge-arrowhead-id="e0"]'
    );
    const edgeHitTarget = graphCanvas(page).locator(
      '[data-edge-hit-target-id="e0"]'
    );
    const getArrowBodyBaseOverlap = async () =>
      graphCanvas(page).evaluate(() => {
        const path = document.querySelector('[data-edge-path-id="e0"]');
        const arrow = document.querySelector('[data-edge-arrowhead-id="e0"]');
        const values = (
          path?.getAttribute('d')?.match(/-?\d+(?:\.\d+)?/g) ?? []
        )
          .map(Number)
          .filter(Number.isFinite);
        const baseX = Number(arrow?.getAttribute('data-edge-arrow-base-x'));
        const baseY = Number(arrow?.getAttribute('data-edge-arrow-base-y'));
        const tipX = Number(arrow?.getAttribute('data-edge-arrow-tip-x'));
        const tipY = Number(arrow?.getAttribute('data-edge-arrow-tip-y'));
        if (
          values.length < 4 ||
          ![baseX, baseY, tipX, tipY].every(Number.isFinite)
        ) {
          return -999;
        }
        const endX = values[values.length - 2];
        const endY = values[values.length - 1];
        const length = Math.hypot(tipX - baseX, tipY - baseY);
        if (length <= 0) return -999;
        return (
          ((endX - baseX) * (tipX - baseX) + (endY - baseY) * (tipY - baseY)) /
          length
        );
      });
    const expectBodyOverlapsArrowBase = async () => {
      await expect.poll(getArrowBodyBaseOverlap).toBeGreaterThan(0.4);
      await expect.poll(getArrowBodyBaseOverlap).toBeLessThanOrEqual(1.1);
    };

    await expect(directedEdge).toBeVisible();
    await expect(directedEdge).toHaveAttribute('stroke', '#64748B');
    await expect(directedEdge).not.toHaveAttribute('marker-end', /./);
    await expect(directedEdge).toHaveAttribute('stroke-linecap', 'butt');
    await expect(arrowhead).toBeVisible();
    await expect(arrowhead).toHaveAttribute('fill', '#64748B');
    await expect(arrowhead).toHaveAttribute('stroke', '#64748B');
    await expect
      .poll(async () =>
        Number(await arrowhead.getAttribute('data-edge-arrow-length'))
      )
      .toBeGreaterThan(14);
    await expect
      .poll(async () =>
        Number(await arrowhead.getAttribute('data-edge-arrow-base-width'))
      )
      .toBeGreaterThan(13);
    await expectBodyOverlapsArrowBase();
    await expectDirectedEdgesAnchored(page);

    await openExportMenu(page);
    const defaultSvgDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const defaultSvgPath = await defaultSvgDownload.path();
    expect(defaultSvgPath).not.toBeNull();
    const defaultExportedSvg = await fs.readFile(defaultSvgPath, 'utf8');
    expect(defaultExportedSvg).toContain('data-edge-arrowhead-id="e0"');
    expect(defaultExportedSvg).toContain('fill="#64748B"');
    expect(defaultExportedSvg).not.toContain('marker-end=');
    await closeExportMenu(page);

    await page.getByText('Frame 3').click();
    await expect(directedEdge).toHaveAttribute('stroke', /#3b82f6/i);
    await expect(arrowhead).toHaveAttribute('fill', /#3b82f6/i);
    await expectBodyOverlapsArrowBase();

    await page.getByRole('button', { name: 'Script Mode' }).click();
    await page.locator('[data-testid="script-modal"] textarea').fill(`
api.edge('e0', '#f59e0b');
`);
    await page.getByRole('button', { name: 'Generate timeline' }).click();
    await expect(page.getByText('Script Mode (Trace Recorder)')).toBeHidden();
    await page.getByText('Frame 2').click();
    await expect(directedEdge).toHaveAttribute('stroke', '#f59e0b');
    await expect(arrowhead).toHaveAttribute('fill', '#f59e0b');
    await expectBodyOverlapsArrowBase();

    await openExportMenu(page);
    const overrideSvgDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const overrideSvgPath = await overrideSvgDownload.path();
    expect(overrideSvgPath).not.toBeNull();
    const overrideExportedSvg = await fs.readFile(overrideSvgPath, 'utf8');
    expect(overrideExportedSvg).toContain('data-edge-arrowhead-id="e0"');
    expect(overrideExportedSvg).toContain('fill="#f59e0b"');
    expect(overrideExportedSvg).not.toContain('marker-end=');
    await closeExportMenu(page);

    const arrowLengthBeforeSelection = Number(
      await arrowhead.getAttribute('data-edge-arrow-length')
    );
    const edgeWidthBeforeSelection = Number(
      await directedEdge.getAttribute('stroke-width')
    );
    await edgeHitTarget.dispatchEvent('click');
    await expect(directedEdge).toHaveAttribute('stroke', '#f59e0b');
    await expect(arrowhead).toHaveAttribute('fill', '#f59e0b');
    await expect(
      graphCanvas(page).locator('[data-edge-selection-underlay-id="e0"]')
    ).toBeVisible();
    await expect
      .poll(async () => Number(await directedEdge.getAttribute('stroke-width')))
      .toBe(edgeWidthBeforeSelection);
    await expect
      .poll(async () =>
        Number(await arrowhead.getAttribute('data-edge-arrow-length'))
      )
      .toBe(arrowLengthBeforeSelection);
    await expectBodyOverlapsArrowBase();

    await page.keyboard.press('Escape');
    await expect(propertyPanel(page)).toHaveAttribute(
      'data-inspector-type',
      'canvas'
    );
    await setRangeValue(page, 'Edge width', 5);
    await expect
      .poll(async () =>
        Number(await arrowhead.getAttribute('data-edge-arrow-length'))
      )
      .toBeGreaterThan(25);
    await expect
      .poll(async () =>
        Number(await arrowhead.getAttribute('data-edge-arrow-base-width'))
      )
      .toBeGreaterThan(20);
    await expectBodyOverlapsArrowBase();

    expect(errors).toEqual([]);
  });

  test('keeps directed edge endpoints anchored through graph interactions', async ({
    page,
  }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    await choosePreset(page, 'dijkstra');
    await expectDirectedEdgesAnchored(page);

    await page.getByLabel('Edge routing').selectOption('bezier');
    await expectDirectedEdgesAnchored(page);

    await setRangeValue(page, 'Node size', 34);
    await setRangeValue(page, 'Edge width', 5);
    await expectDirectedEdgesAnchored(page);

    await dragFirstGraphNode(page);
    await expect(graphCanvas(page)).toBeVisible();
    await expectDirectedEdgesAnchored(page);

    for (const layout of ['Circle', 'Tree', 'Force']) {
      await page.getByRole('button', { name: layout, exact: true }).click();
      await expect(graphCanvas(page)).toBeVisible();
      await expectDirectedEdgesAnchored(page);
    }

    await choosePreset(page, 'kruskal-mst');
    await page.getByText('Frame 6').click();
    await expect(
      graphCanvas(page).locator('[data-edge-path-id]').first()
    ).toBeVisible();

    await choosePreset(page, 'dijkstra-shortest-paths');
    await page.getByText('Frame 2').click();
    await expectDirectedEdgesAnchored(page);

    expect(errors).toEqual([]);
  });

  test('exports the default timeline as a PPTX slideshow', async ({ page }) => {
    const errors = watchForUnexpectedErrors(page);

    await page.goto('/');
    await expect(graphCanvas(page)).toBeVisible();

    const frameCounter = page.getByText(/^\d+ \/ \d+$/).first();
    const initialFrameCounter = await frameCounter.textContent();
    const [initialFrameNumber, initialFrameCount] = initialFrameCounter
      .split('/')
      .map(value => Number(value.trim()));

    await openExportMenu(page);
    await expect(page.getByTestId('slideshow-export-button')).toBeVisible();
    await expect(page.getByTestId('slideshow-export-button')).toBeEnabled();
    await expect(page.getByTestId('svg-export-button')).toBeVisible();
    await expect(page.getByTestId('svg-export-button')).toBeEnabled();
    await expect(page.getByTestId('png-export-button')).toBeVisible();
    await expect(page.getByTestId('png-export-button')).toBeEnabled();
    await expect(page.getByTestId('image-export-controls')).toBeVisible();
    const pngScaleSelect = page.getByTestId('png-scale-select');
    const imageFramingSelect = page.getByTestId('image-framing-select');
    await expect(pngScaleSelect).toHaveValue('2');
    await expect(imageFramingSelect).toHaveValue('viewport');
    await expect(imageFramingSelect).toContainText('Editor view');
    await expect(imageFramingSelect).toContainText('Slide 16:9');
    await expect(page.getByTestId('export-frame-range-controls')).toBeVisible();
    await expect(page.getByRole('radio', { name: 'All' })).toBeChecked();
    await expect(
      page.getByRole('radio', { name: 'Selected' })
    ).not.toBeChecked();
    await expect(page.getByRole('radio', { name: 'Range' })).not.toBeChecked();

    const defaultTimelineSvgDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    await expect(page.getByText('SVG exported')).toBeVisible();
    const defaultTimelineSvgPath = await defaultTimelineSvgDownload.path();
    expect(defaultTimelineSvgPath).not.toBeNull();
    const defaultTimelineSvgText = await fs.readFile(
      defaultTimelineSvgPath,
      'utf8'
    );
    expect(
      getSvgRootAttribute(defaultTimelineSvgText, 'data-export-framing')
    ).toBe('viewport');
    expectReasonableFittedViewBox(defaultTimelineSvgText);

    const twoXDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('png-export-button'),
      filenamePattern: /\.png$/,
    });
    await expect(page.getByText('PNG exported')).toBeVisible();
    const twoXDimensions = await readPngDimensions(twoXDownload);
    expect(
      Math.max(twoXDimensions.width, twoXDimensions.height)
    ).toBeLessThanOrEqual(4096);

    await pngScaleSelect.selectOption('1');
    await expect(pngScaleSelect).toHaveValue('1');
    const oneXDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('png-export-button'),
      filenamePattern: /\.png$/,
    });
    const oneXDimensions = await readPngDimensions(oneXDownload);
    expect(
      Math.abs(twoXDimensions.width - oneXDimensions.width * 2)
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(twoXDimensions.height - oneXDimensions.height * 2)
    ).toBeLessThanOrEqual(1);

    await pngScaleSelect.selectOption('3');
    await expect(pngScaleSelect).toHaveValue('3');
    await imageFramingSelect.selectOption('fit');
    await expect(imageFramingSelect).toHaveValue('fit');
    const graphTransformGroup = graphCanvas(page)
      .locator('[data-export-content="true"]')
      .locator('..');
    const graphTransformBeforeFitExport =
      await graphTransformGroup.getAttribute('transform');

    await closeExportMenu(page);
    await page.getByRole('checkbox', { name: /^Legend$/ }).check();
    await expandLegendEditor(page);
    await page.getByTestId('custom-legend-title-input').fill('Export Key');
    await page.getByTestId('custom-legend-mode-select').selectOption('custom');
    await page.getByTestId('custom-legend-add-entry').click();
    await page.getByTestId('custom-legend-entry-group-0').fill('Edges');
    await page.getByTestId('custom-legend-entry-label-0').fill('Critical path');
    await page.getByTestId('custom-legend-entry-kind-0').selectOption('edge');
    await page.getByTestId('custom-legend-entry-color-0').fill('#f59e0b');
    await expect(page.getByTestId('custom-export-legend')).toBeVisible();
    await closeLegendEditor(page);
    await dragLegend(page, { dx: -180, dy: -120 });

    await openExportMenu(page);
    const previewImage = await expectExportPreview(page);
    await expect
      .poll(() =>
        previewImage.evaluate(async image => (await fetch(image.src)).text())
      )
      .toContain('Export Key');
    const previewSvgText = await previewImage.evaluate(async image =>
      (await fetch(image.src)).text()
    );
    expect(previewSvgText).toContain('Export Key');
    expect(previewSvgText).toContain('data-legend-position="custom"');
    const customSvgDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const customSvgPath = await customSvgDownload.path();
    expect(customSvgPath).not.toBeNull();
    const customSvgText = await fs.readFile(customSvgPath, 'utf8');
    expect(customSvgText).toContain('data-legend-position="custom"');
    expect(customSvgText).toMatch(
      /data-legend-position="custom"[^>]+transform="translate\([^"]+\)"/
    );
    const threeXDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('png-export-button'),
      filenamePattern: /\.png$/,
    });
    const threeXDimensions = await readPngDimensions(threeXDownload);
    expect(
      Math.max(threeXDimensions.width, threeXDimensions.height)
    ).toBeLessThanOrEqual(4096);
    expect(
      Math.abs(
        threeXDimensions.width -
          Number(getSvgRootAttribute(await getPreviewSvgText(page), 'width')) *
            3
      )
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(
        threeXDimensions.height -
          Number(getSvgRootAttribute(await getPreviewSvgText(page), 'height')) *
            3
      )
    ).toBeLessThanOrEqual(1);
    await expect(graphTransformGroup).toHaveAttribute(
      'transform',
      graphTransformBeforeFitExport
    );

    await imageFramingSelect.selectOption('slide');
    await expect(imageFramingSelect).toHaveValue('slide');
    await expect(page.getByTestId('export-preview-panel')).toHaveAttribute(
      'data-preview-framing',
      'slide'
    );
    await expect
      .poll(() =>
        previewImage.evaluate(async image => (await fetch(image.src)).text())
      )
      .toContain('data-export-framing="slide"');
    const slidePreviewSvgText = await previewImage.evaluate(async image =>
      (await fetch(image.src)).text()
    );
    expectSlideFramedSvg(slidePreviewSvgText);
    const slideSvgDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    const slideSvgPath = await slideSvgDownload.path();
    expect(slideSvgPath).not.toBeNull();
    expectSlideFramedSvg(await fs.readFile(slideSvgPath, 'utf8'));
    const slidePngDownload = await expectDownloadFrom({
      page,
      locator: page.getByTestId('png-export-button'),
      filenamePattern: /\.png$/,
    });
    expect(await readPngDimensions(slidePngDownload)).toEqual({
      width: 3120,
      height: 1755,
    });

    await page.getByRole('button', { name: 'Export MP4' }).click();
    await expect(page.getByText('Export MP4 Video')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Export MP4 Video')).toBeHidden();

    await openExportMenu(page);
    const allFramesSlideshow = await expectDownloadFrom({
      page,
      locator: page.getByTestId('slideshow-export-button'),
      filenamePattern: /\.pptx$/,
    });
    const allFrameSlides = await readPptxPresentation(allFramesSlideshow);
    expect(allFrameSlides).toHaveLength(initialFrameCount);
    expect(allFrameSlides.map(slide => slide.image)).toEqual(
      Array.from({ length: initialFrameCount }, () => ({
        width: 1040,
        height: 585,
      }))
    );
    allFrameSlides.forEach((slide, index) => {
      expect(slide.description).toContain(`Graph Studio Frame ${index + 1}:`);
    });

    await expect(page.getByText('Slideshow exported')).toBeVisible();
    await expect(frameCounter).toHaveText(initialFrameCounter);
    await expect(graphCanvas(page)).toBeVisible();

    await page.getByRole('radio', { name: 'Selected' }).check();
    await expect(page.getByRole('radio', { name: 'Selected' })).toBeChecked();
    const currentFrameSlideshow = await expectDownloadFrom({
      page,
      locator: page.getByTestId('slideshow-export-button'),
      filenamePattern: /\.pptx$/,
    });
    const currentFrameSlides = await readPptxPresentation(
      currentFrameSlideshow
    );
    expect(currentFrameSlides).toEqual([
      expect.objectContaining({
        description: expect.stringContaining(
          `Graph Studio Frame ${initialFrameNumber}:`
        ),
        image: { width: 1040, height: 585 },
      }),
    ]);
    await expect(frameCounter).toHaveText(initialFrameCounter);

    await closeExportMenu(page);
    await choosePreset(page, 'bfs');
    await openExportMenu(page);
    await page.getByRole('radio', { name: 'Range' }).check();
    await expect(page.getByRole('radio', { name: 'Range' })).toBeChecked();
    await page.getByLabel('Export start frame').fill('1');
    await page.getByLabel('Export end frame').fill('2');
    const rangeSlideshow = await expectDownloadFrom({
      page,
      locator: page.getByTestId('slideshow-export-button'),
      filenamePattern: /\.pptx$/,
    });
    const rangeSlides = await readPptxPresentation(rangeSlideshow);
    expect(rangeSlides).toEqual([
      expect.objectContaining({
        description: expect.stringContaining(
          `Graph Studio Frame 1: ${GRAPH_PRESETS.bfs.steps[0].description}`
        ),
        image: { width: 1040, height: 585 },
      }),
      expect.objectContaining({
        description: expect.stringContaining(
          `Graph Studio Frame 2: ${GRAPH_PRESETS.bfs.steps[1].description}`
        ),
        image: { width: 1040, height: 585 },
      }),
    ]);
    await expect(graphCanvas(page)).toBeVisible();

    expect(errors).toEqual([]);
  });
});

test.describe('Audit regressions', () => {
  test('rejects malformed visual properties without replacing the graph', async ({
    page,
  }) => {
    await page.goto('/');
    const before = await getNodePositionSnapshot(page);
    await openImportMenu(page);
    await page.getByTestId('project-import-input').setInputFiles({
      name: 'bad-color.graphviz.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          format: 'graph-viz-project',
          version: 1,
          graph: {
            nodes: [{ id: 0, label: 'bad', x: 520, y: 420, color: 42 }],
            edges: [],
          },
          timeline: { steps: [] },
        })
      ),
    });
    await expect(
      page.getByText(/Project import error:.*invalid color/)
    ).toBeVisible();
    expect(await getNodePositionSnapshot(page)).toEqual(before);
    await expect(graphCanvas(page)).toBeVisible();
  });

  test('contains dialog focus and restores the trigger', async ({ page }) => {
    await page.goto('/');
    const trigger = page.getByRole('button', {
      name: 'Script Mode',
      exact: true,
    });
    await trigger.click();
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('button', { name: 'Close', exact: true })
    ).toBeFocused();
    await expect(page.getByLabel('JavaScript trace')).toBeVisible();
    await dialog.getByRole('button', { name: 'Generate timeline' }).focus();
    await page.keyboard.press('Tab');
    await expect(
      dialog.getByRole('button', { name: 'Close', exact: true })
    ).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect(page.locator('#root')).not.toHaveAttribute('inert');
  });

  test('supports keyboard selection, movement, connection, and creation', async ({
    page,
  }) => {
    await page.goto('/');
    const canvas = graphCanvas(page);
    await canvas.focus();
    await page.keyboard.press('Tab');
    const first = canvas.locator('[data-node-id="0"]');
    await expect(first).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(first).toHaveAttribute('aria-pressed', 'true');
    const before = await getNodePositionSnapshot(page);
    await page.keyboard.press('Alt+ArrowRight');
    await expect
      .poll(async () => (await getNodePositionSnapshot(page))[0].x)
      .toBe(before[0].x + 28);
    await page.keyboard.press('ArrowRight');
    await expect(canvas.locator('[data-node-id="1"]')).toBeFocused();
    await page.getByRole('button', { name: 'Draw Edge', exact: true }).click();
    // Draw Edge starts from the selected node; choose a target using the graph keyboard.
    await canvas.locator('[data-node-id="2"]').focus();
    await page.keyboard.press('Enter');
    await expect(canvas.locator('[data-edge-id]')).toHaveCount(5);
    await page.getByRole('button', { name: 'Add Node', exact: true }).click();
    await canvas.focus();
    await page.keyboard.press('Enter');
    await expect(canvas.locator('[data-node-id]')).toHaveCount(6);
  });

  test('undoes a complete drag and restores the saved draft after reload', async ({
    page,
  }) => {
    await page.goto('/');
    const before = await getNodePositionSnapshot(page);
    const box = await getRequiredBox(graphNodeCircles(page).first());
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      box.x + box.width / 2 + 130,
      box.y + box.height / 2 + 40,
      { steps: 12 }
    );
    await page.mouse.up();
    await expect
      .poll(async () => (await getNodePositionSnapshot(page))[0].x)
      .not.toBe(before[0].x);
    await graphCanvas(page).focus();
    await page.keyboard.press('Control+z');
    await expect.poll(() => getNodePositionSnapshot(page)).toEqual(before);
    await graphCanvas(page).locator('[data-node-id="0"]').click();
    await propertyPanel(page)
      .getByLabel('Label', { exact: true })
      .fill('Recovered draft');
    await propertyPanel(page).getByLabel('Label', { exact: true }).blur();
    await expect(
      page.getByTestId('local-draft-status').getByText(/Saved locally/)
    ).toBeVisible();
    await page.reload();
    await expect(
      graphCanvas(page).locator('[data-node-label-id="0"]')
    ).toHaveText('Recovered draft');
  });

  test('keeps labels readable and default legend consistent with statuses', async ({
    page,
  }) => {
    await page.goto('/');
    await graphCanvas(page).locator('[data-node-id="0"]').click();
    const visualState = page.getByLabel('Node visual state');
    await visualState.selectOption('node-queued');
    const node = graphCanvas(page).locator('[data-node-id="0"]');
    await expect(node.locator('circle').first()).toHaveAttribute(
      'fill',
      '#EAB308'
    );
    await expect(node.locator('circle').first()).toHaveAttribute(
      'stroke-dasharray',
      '6 3'
    );
    await visualState.selectOption('');
    await page.getByLabel('Custom color', { exact: true }).fill('#000000');
    await expect(node.locator('[data-node-label-id]')).toHaveAttribute(
      'fill',
      '#FFFFFF'
    );
    await page.getByRole('button', { name: 'Toggle theme' }).click();
    await expect(node.locator('[data-node-label-id]')).toHaveAttribute(
      'fill',
      '#FFFFFF'
    );
  });

  test('can cancel a force layout and keep the project unchanged', async ({
    page,
  }) => {
    await page.goto('/');
    const graph = {
      nodes: Array.from({ length: 1000 }, (_, id) => ({
        id,
        label: String(id),
        x: 400 + (id % 30) * 30,
        y: 200 + Math.floor(id / 30) * 30,
      })),
      edges: [],
    };
    await openImportMenu(page);
    await page.getByTestId('project-import-input').setInputFiles({
      name: 'large.graphviz.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          format: 'graph-viz-project',
          version: 1,
          graph,
          timeline: { steps: [] },
        })
      ),
    });
    await expect(graphCanvas(page).locator('[data-node-id]')).toHaveCount(1000);
    const before = await getNodePositionSnapshot(page);
    await page.getByRole('button', { name: 'Force', exact: true }).click();
    await page
      .getByRole('button', { name: 'Cancel layout', exact: true })
      .click();
    await expect(
      page.getByText('Layout cancelled', { exact: true })
    ).toBeVisible();
    expect(await getNodePositionSnapshot(page)).toEqual(before);
  });
});

test.describe('Preset presentation and export fidelity', () => {
  test('all presets show readable frame text and keep graph clear of overlays', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/');
    for (const [name, preset] of Object.entries(GRAPH_PRESETS)) {
      await choosePreset(page, name);
      const cards = page.getByTestId('timeline-frame-card');
      await cards.last().click();
      await expect(page.getByTestId('frame-caption-overlay')).toHaveAttribute(
        'data-caption-truncated',
        'false'
      );
      for (const n of preset.graph.nodes) {
        await expect(
          graphCanvas(page).locator(`[data-node-label-id="${n.id}"]`)
        ).toHaveText(n.label);
      }
      await expect
        .poll(
          async () =>
            graphCanvas(page).evaluate(svg => {
              const area = svg.getBoundingClientRect();
              const obstacles = [
                ...svg.querySelectorAll(
                  '[data-legend-position],[data-caption-overlay]'
                ),
              ].map(el => el.getBoundingClientRect());
              return [
                ...svg.querySelectorAll('[data-node-id] circle:first-of-type'),
              ].every(el => {
                const b = el.getBoundingClientRect();
                return (
                  b.left >= area.left &&
                  b.right <= area.right &&
                  b.top >= area.top &&
                  b.bottom <= area.bottom &&
                  obstacles.every(
                    o =>
                      b.right <= o.left ||
                      b.left >= o.right ||
                      b.bottom <= o.top ||
                      b.top >= o.bottom
                  )
                );
              });
            }),
          {
            message: `${name}: nodes must be visible and clear of captions/legend`,
          }
        )
        .toBe(true);
    }
  });

  test('editor view preserves graph and overlay proportions in image and 16:9 previews', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto('/');
    await choosePreset(page, 'dijkstra-shortest-paths');
    await page.getByTestId('timeline-frame-card').last().click();
    const before = await graphCanvas(page).evaluate(svg => ({
      transform: svg
        .querySelector('[data-graph-view-transform]')
        .getAttribute('transform'),
      overlay: [
        ...svg.querySelectorAll(
          '[data-legend-position],[data-caption-overlay]'
        ),
      ].map(el => ({
        transform: el.getAttribute('transform'),
        text: el.textContent,
      })),
      nodes: [...svg.querySelectorAll('[data-node-label-id]')].map(
        el => el.textContent
      ),
    }));
    const menu = await openExportMenu(page);
    await expect(menu.getByLabel('Image Framing')).toHaveValue('viewport');
    const image = await getPreviewSvgText(page);
    const inspect = text =>
      page.evaluate(text => {
        const svg = new DOMParser().parseFromString(text, 'image/svg+xml');
        return {
          transform: svg
            .querySelector('[data-graph-view-transform]')
            .getAttribute('transform'),
          overlay: [
            ...svg.querySelectorAll(
              '[data-legend-position],[data-caption-overlay]'
            ),
          ].map(el => ({
            transform: el.getAttribute('transform'),
            text: el.textContent,
          })),
          nodes: [...svg.querySelectorAll('[data-node-label-id]')].map(
            el => el.textContent
          ),
        };
      }, text);
    const reviewed = await inspect(image);
    expect(reviewed.transform).toBe(before.transform);
    expect(reviewed.nodes).toEqual(before.nodes);
    expect(reviewed.overlay.map(o => o.text)).toEqual(
      before.overlay.map(o => o.text)
    );
    await menu
      .getByRole('button', { name: 'Preview video / slides · 16:9' })
      .click();
    await expect
      .poll(async () =>
        getSvgRootAttribute(
          await getPreviewSvgText(page),
          'data-export-framing'
        )
      )
      .toBe('presentation');
    const slide = await getPreviewSvgText(page);
    expect(await inspect(slide)).toEqual(reviewed);
    expect(getSvgViewBox(slide)[2] / getSvgViewBox(slide)[3]).toBeCloseTo(
      16 / 9,
      4
    );
    expect(slide).toContain('clip-path="url(#graphstudio-reviewed-viewport)"');
    const download = await expectDownloadFrom({
      page,
      locator: menu.getByTestId('svg-export-button'),
      filenamePattern: /\.svg$/,
    });
    expect(await fs.readFile(await download.path(), 'utf8')).toBe(slide);
  });
});
