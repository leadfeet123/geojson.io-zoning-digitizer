// @vitest-environment jsdom

import { PdfViewer } from 'app/components/pdf_viewer/PdfViewer';
import { createStore, Provider } from 'jotai';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { pdfExcludedRegionsAtom } from 'state/digitizer';
import { afterEach, describe, expect, it, vi } from 'vitest';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('app/lib/spatial_extraction_engine', () => ({
  spatialExtractionEngine: {
    extractShapes: vi.fn()
  }
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 1,
      getPage: () =>
        Promise.resolve({
          getViewport: ({ scale }: { scale: number }) => ({
            width: 320 * scale,
            height: 400 * scale
          }),
          render: () => ({ promise: Promise.resolve(), cancel: vi.fn() })
        })
    }),
    destroy: vi.fn()
  })
}));

describe('PdfViewer workspace control', () => {
  let container: HTMLDivElement;

  afterEach(() => {
    if (container?.parentNode) {
      container.parentNode.removeChild(container);
    }
  });

  it('toggles the PDF workspace and reflects the current view', () => {
    const onToggleMaximize = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <PdfViewer file={null} onToggleMaximize={onToggleMaximize} />
      );
    });

    const maximizeButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Maximize PDF workspace"]'
    );
    expect(maximizeButton).not.toBeNull();

    act(() => {
      maximizeButton?.click();
    });
    expect(onToggleMaximize).toHaveBeenCalledOnce();

    act(() => {
      root.render(
        <PdfViewer
          file={null}
          isMaximized
          onToggleMaximize={onToggleMaximize}
        />
      );
    });

    expect(
      container.querySelector('button[aria-label="Restore split workspace"]')
    ).not.toBeNull();

    act(() => {
      root.unmount();
    });
  });

  it('switches from cropping to point picking and lets clicks pass through point markers', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const file = new File(['pdf'], 'map.pdf', { type: 'application/pdf' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => Promise.resolve(new ArrayBuffer(0))
    });
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
    context.mockReturnValue({} as CanvasRenderingContext2D);
    const onPdfCoordinatePick = vi.fn();
    const point = {
      id: 'existing',
      pdf: { x: 10, y: 20, page: 1 },
      map: { lon: -72, lat: 42 },
      confirmed: true
    };
    const render = (isPickingPdfPoint: boolean) => (
      <PdfViewer
        file={file}
        isPickingPdfPoint={isPickingPdfPoint}
        controlPoints={[point]}
        onPdfCoordinatePick={onPdfCoordinatePick}
      />
    );

    await act(async () => {
      root.render(render(false));
      await Promise.resolve();
    });
    const workflow = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.includes('Legend & shape extraction')
    );
    act(() => workflow?.click());
    const crop = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Crop legend'
    );
    expect(crop).toBeDefined();
    act(() => crop?.click());
    expect(container.textContent).toContain('Legend crop active');

    await act(async () => {
      root.render(render(true));
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain('Legend crop active');
    expect(crop?.disabled).toBe(true);
    const marker = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Control point 1 on page 1"]'
    );
    expect(marker?.disabled).toBe(true);
    expect(marker?.classList.contains('pointer-events-none')).toBe(true);
    const pdfCanvas = container.querySelector<HTMLCanvasElement>('canvas');
    expect(pdfCanvas).not.toBeNull();
    act(() => {
      pdfCanvas?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 20 })
      );
    });
    expect(onPdfCoordinatePick).toHaveBeenCalledWith({ x: 10, y: 20, page: 1 });
    act(() => root.unmount());
    context.mockRestore();
  });

  it('defaults parcel GeoJSON extraction mode to individual parcel classification', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const file = new File(['pdf'], 'map.pdf', { type: 'application/pdf' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => Promise.resolve(new ArrayBuffer(0))
    });
    const context = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({} as CanvasRenderingContext2D);

    await act(async () => {
      root.render(<PdfViewer file={file} />);
      await Promise.resolve();
    });

    const workflow = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.includes('Legend & shape extraction')
    );
    act(() => workflow?.click());

    const parcelInput = container.querySelector<HTMLInputElement>(
      'input[accept*="geojson"]'
    );
    expect(parcelInput).not.toBeNull();

    const parcelGeoJson = new File(
      [JSON.stringify({ type: 'FeatureCollection', features: [] })],
      'parcels.geojson',
      { type: 'application/geo+json' }
    );
    Object.defineProperty(parcelInput!, 'files', {
      value: [parcelGeoJson],
      configurable: true
    });

    act(() => {
      parcelInput?.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const modeSelect = container.querySelector<HTMLSelectElement>(
      '#parcel-extraction-mode'
    );
    expect(modeSelect).not.toBeNull();
    expect(modeSelect?.value).toBe('classify_parcels');
    expect(Array.from(modeSelect!.options).map((opt) => opt.value)).toEqual([
      'classify_parcels',
      'dissolve_parcels',
      'snap_outlines'
    ]);

    act(() => root.unmount());
    context.mockRestore();
  });

  it('allows drawing, viewing, and removing excluded PDF sections inside Legend & shape extraction', async () => {
    const store = createStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const file = new File(['pdf'], 'zoning_with_tables.pdf', {
      type: 'application/pdf'
    });
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => Promise.resolve(new ArrayBuffer(0))
    });
    const context = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({} as CanvasRenderingContext2D);

    await act(async () => {
      root.render(
        <Provider store={store}>
          <PdfViewer file={file} />
        </Provider>
      );
      await Promise.resolve();
    });

    const workflow = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.includes('Legend & shape extraction')
    );
    act(() => workflow?.click());

    expect(container.textContent).toContain(
      'Exclude PDF sections from analysis'
    );

    const excludeBtn = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Exclude area'
    );
    expect(excludeBtn).toBeDefined();

    act(() => excludeBtn?.click());
    expect(container.textContent).toContain('Exclusion box active');

    const pdfCanvas = container.querySelector<HTMLCanvasElement>('canvas');
    expect(pdfCanvas).not.toBeNull();

    // Drag a box from (20, 220) to (140, 340) on the rendered PDF canvas
    act(() => {
      pdfCanvas?.dispatchEvent(
        new MouseEvent('mousedown', {
          bubbles: true,
          clientX: 20,
          clientY: 220
        })
      );
    });
    act(() => {
      pdfCanvas?.dispatchEvent(
        new MouseEvent('mousemove', {
          bubbles: true,
          clientX: 140,
          clientY: 340
        })
      );
    });
    await act(async () => {
      pdfCanvas?.dispatchEvent(
        new MouseEvent('mouseup', {
          bubbles: true,
          clientX: 140,
          clientY: 340
        })
      );
      await Promise.resolve();
    });

    const storedExclusions = store.get(pdfExcludedRegionsAtom);
    expect(storedExclusions).toHaveLength(1);
    expect(storedExclusions[0]).toMatchObject({
      page: 1,
      x: 20,
      y: 220,
      width: 120,
      height: 120
    });

    // Visual overlay box and summary badge are rendered on the PDF viewer
    expect(
      container.querySelector('[data-testid="pdf-excluded-region-1"]')
    ).not.toBeNull();
    expect(container.textContent).toContain('1 excluded');
    expect(container.textContent).toContain('Excluded 1');

    // Removing the excluded area clears both Jotai state and the PDF overlay
    const removeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Excluded 1 on page 1"]'
    );
    expect(removeBtn).not.toBeNull();
    act(() => removeBtn?.click());

    expect(store.get(pdfExcludedRegionsAtom)).toHaveLength(0);
    expect(
      container.querySelector('[data-testid="pdf-excluded-region-1"]')
    ).toBeNull();

    act(() => root.unmount());
    context.mockRestore();
  });

  it('badges outline-only legend entries and allows adjusting solid-fill swatch colors', async () => {
    const { extractedLegendAtom } = await import('state/digitizer');
    const store = createStore();
    store.set(extractedLegendAtom, {
      boundary_line: '#000000',
      zones: [
        {
          code: 'RS-2',
          description: 'Residential Single',
          color: '#ffd37e',
          symbol_type: 'fill',
          calibration_source: 'vector'
        },
        {
          code: 'GAOD',
          description: 'Grandview Avenue Overlay District',
          color: '#8500a8',
          symbol_type: 'outline',
          calibration_source: 'vector'
        }
      ]
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const file = new File(['pdf'], 'gvh.pdf', { type: 'application/pdf' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => Promise.resolve(new ArrayBuffer(0))
    });
    const context = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({} as CanvasRenderingContext2D);

    await act(async () => {
      root.render(
        <Provider store={store}>
          <PdfViewer file={file} />
        </Provider>
      );
      await Promise.resolve();
    });

    const workflow = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.includes('Legend & shape extraction')
    );
    act(() => workflow?.click());

    expect(container.textContent).toContain('RS-2');
    expect(container.textContent).toContain('GAOD');
    expect(container.textContent).toContain('outline');

    const colorInput = container.querySelector<HTMLInputElement>(
      'input[type="color"][aria-label="Color for RS-2"]'
    );
    expect(colorInput).not.toBeNull();
    expect(
      container.querySelector(
        'input[type="color"][aria-label="Color for GAOD"]'
      )
    ).toBeNull();

    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      setValue?.call(colorInput, '#f0c060');
      colorInput!.dispatchEvent(new Event('input', { bubbles: true }));
      colorInput!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(store.get(extractedLegendAtom)?.zones[0].color).toBe('#f0c060');

    act(() => root.unmount());
    context.mockRestore();
  });

  it('defaults high-density legend zones to PDF outline with per-zone toggles and exposes the high-density post-pass checkbox', async () => {
    const { extractedLegendAtom } = await import('state/digitizer');
    const store = createStore();
    store.set(extractedLegendAtom, {
      boundary_line: '#000000',
      zones: [
        {
          code: 'RS-2',
          description: 'Residential Single',
          color: '#ffd37e',
          symbol_type: 'fill',
          calibration_source: 'vector'
        },
        {
          code: 'RA',
          description: 'Residential Apartment',
          color: '#a87000',
          symbol_type: 'fill',
          calibration_source: 'vector'
        },
        {
          code: 'GAOD',
          description: 'Grandview Avenue Overlay District',
          color: '#8500a8',
          symbol_type: 'outline',
          calibration_source: 'vector'
        }
      ]
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const file = new File(['pdf'], 'gvh.pdf', { type: 'application/pdf' });
    Object.defineProperty(file, 'arrayBuffer', {
      value: () => Promise.resolve(new ArrayBuffer(0))
    });
    const context = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({} as CanvasRenderingContext2D);

    await act(async () => {
      root.render(
        <Provider store={store}>
          <PdfViewer file={file} />
        </Provider>
      );
      await Promise.resolve();
    });

    const workflow = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent?.includes('Legend & shape extraction')
    );
    act(() => workflow?.click());

    const rs2Toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Geometry mode for RS-2: Parcel. Click to use PDF outline"]'
    );
    const raToggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Geometry mode for RA: PDF outline. Click to use parcels"]'
    );
    expect(rs2Toggle).not.toBeNull();
    expect(rs2Toggle?.getAttribute('aria-pressed')).toBe('false');
    expect(raToggle).not.toBeNull();
    expect(raToggle?.getAttribute('aria-pressed')).toBe('true');

    // Outline-only overlay should not have a geometry toggle button
    expect(
      container.querySelector('button[aria-label*="Geometry mode for GAOD"]')
    ).toBeNull();

    // Clicking RA switches it to Parcel; clicking RS-2 switches it to PDF outline
    act(() => raToggle?.click());
    expect(store.get(extractedLegendAtom)?.zones[1].geometry_source).toBe(
      'parcel'
    );
    act(() => rs2Toggle?.click());
    expect(store.get(extractedLegendAtom)?.zones[0].geometry_source).toBe(
      'pdf_outline'
    );

    // Load a parcel GeoJSON file to verify the Option 2 post-pass checkbox appears checked by default
    const parcelInput = container.querySelector<HTMLInputElement>(
      'input[accept*="geojson"]'
    );
    const parcelGeoJson = new File(
      [JSON.stringify({ type: 'FeatureCollection', features: [] })],
      'parcels.geojson',
      { type: 'application/geo+json' }
    );
    Object.defineProperty(parcelInput!, 'files', {
      value: [parcelGeoJson],
      configurable: true
    });
    act(() => {
      parcelInput?.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const postPassCheckbox = container.querySelector<HTMLInputElement>(
      '#parcel-high-density-postpass'
    );
    expect(postPassCheckbox).not.toBeNull();
    expect(postPassCheckbox?.checked).toBe(true);

    act(() => {
      postPassCheckbox?.click();
    });
    expect(postPassCheckbox?.checked).toBe(false);

    act(() => root.unmount());
    context.mockRestore();
  });
});
