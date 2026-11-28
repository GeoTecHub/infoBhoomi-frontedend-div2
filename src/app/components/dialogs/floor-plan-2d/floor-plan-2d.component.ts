import { CommonModule } from '@angular/common';
import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  Inject,
  OnInit,
  ViewChild,
  inject,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DragDropModule } from '@angular/cdk/drag-drop';
import { MAT_DIALOG_DATA, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';

import {
  APIsService,
  FloorPlanApartment,
  FloorPlanFloor,
  FloorPlanPolygon,
  FloorPlanResponse,
  FloorPlanRoom,
} from '../../../services/api.service';
import { NotificationService } from '../../../services/notifications.service';
import { DrawService, SelectedFeatureInfo } from '../../../services/draw.service';
import { SidebarControlService } from '../../../services/sidebar-control.service';
import { qa, qaErr } from '../../../core/qa-log';

export interface FloorPlan2dData {
  /** survey_rep.id of the building (layer 3). */
  buildingSuId: number;
  buildingName?: string | null;
  /** Floor to open on (0 = lowest). Wins over roomId / hitZ. */
  floorIndex?: number | null;
  /** CityJSON room id that was right-clicked in 3D — opens that room's floor. */
  roomId?: string | null;
  /** Height (m, local) of the 3D right-click point — fallback floor finder. */
  hitZ?: number | null;
}

/** One drawable room on the current floor. */
interface PlanRoom extends FloorPlanRoom {
  /** SVG path ("d") in plan coordinates (y flipped so north is up). */
  path: string;
  labelX: number;
  labelY: number;
  /** font size (plan metres) that fits the name inside the room */
  labelSize: number;
}

const PRIVATE_TYPES = ['RESIDENTIAL', 'COMMERCIAL'];
const COMMON_TYPES = ['CIRCULATION', 'SERVICE', 'PARKING', 'AMENITY'];

/** Distinct, readable fills for apartments (cycled). */
const APT_COLORS = [
  '#81c784', '#64b5f6', '#ba68c8', '#4db6ac', '#f06292',
  '#9575cd', '#4fc3f7', '#aed581', '#ff8a65', '#7986cb',
];

/**
 * 2D Floor Plan window (P4c).
 *
 * Opened from the 3D viewer by right-clicking a floor. Shows one floor of an
 * imported building as a flat plan. The user picks rooms (click, or Shift-drag
 * a box) and either adds them to an existing apartment or creates a new one.
 * The backend fills the apartment's floor number and floor area from the rooms,
 * and the side panel's Building tab is refreshed so those fields appear there.
 *
 * Non-modal and draggable, so the side panel stays usable beside it.
 */
@Component({
  selector: 'app-floor-plan-2d',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CommonModule, FormsModule, DragDropModule, MatDialogModule, MatProgressSpinnerModule],
  templateUrl: './floor-plan-2d.component.html',
  styleUrl: './floor-plan-2d.component.css',
})
export class FloorPlan2dComponent implements OnInit {
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly api = inject(APIsService);
  private readonly notify = inject(NotificationService);
  private readonly drawService = inject(DrawService);
  private readonly sidebarService = inject(SidebarControlService);

  @ViewChild('svgEl') svgEl?: ElementRef<SVGSVGElement>;

  loading = true;
  saving = false;
  errorMsg = '';
  /** true once anything is saved, so the 3D viewer refreshes on close. */
  private dirty = false;

  plan: FloorPlanResponse | null = null;
  floorIdx = 0;
  rooms: PlanRoom[] = [];
  apartments: FloorPlanApartment[] = [];

  /** room_ids picked for assignment (unassigned rooms only). */
  selected = new Set<string>();
  /** apartment currently in focus (its rooms are outlined). */
  activeApt: FloorPlanApartment | null = null;
  hoverRoomId: string | null = null;

  // new-apartment form
  readonly privateTypes = PRIVATE_TYPES;
  readonly commonTypes = COMMON_TYPES;
  mode: 'existing' | 'new' = 'new';
  newType = 'RESIDENTIAL';
  newCadastral = '';
  newName = '';
  targetAptId: number | null = null;

  // view box (plan metres, y flipped)
  vb = { x: 0, y: 0, w: 10, h: 10 };
  private homeVb = { x: 0, y: 0, w: 10, h: 10 };
  fontSize = 0.4;

  // pointer state (pan / box select)
  private drag: { sx: number; sy: number; vx: number; vy: number; box: boolean; moved: boolean } | null = null;
  box: { x: number; y: number; w: number; h: number } | null = null;

  constructor(
    public dialogRef: MatDialogRef<FloorPlan2dComponent, boolean>,
    @Inject(MAT_DIALOG_DATA) public data: FloorPlan2dData,
  ) {}

  ngOnInit(): void {
    this.load(true);
  }

  // ------------------------------------------------------------ derived
  get floor(): FloorPlanFloor | null {
    return this.plan?.floors[this.floorIdx] ?? null;
  }

  get floors(): FloorPlanFloor[] {
    return this.plan?.floors ?? [];
  }

  get selectedRooms(): PlanRoom[] {
    return this.rooms.filter((r) => this.selected.has(r.room_id));
  }

  get selectedArea(): number {
    return this.selectedRooms.reduce((s, r) => s + (r.area_m2 ?? 0), 0);
  }

  get isNewPrivate(): boolean {
    return PRIVATE_TYPES.includes(this.newType);
  }

  get unassignedOnFloor(): number {
    return this.rooms.filter((r) => r.unit_su_id != null && r.lsbu_su_id == null).length;
  }

  get targetApt(): FloorPlanApartment | null {
    return this.apartments.find((a) => a.su_id === this.targetAptId) ?? null;
  }

  aptLabel(a: FloorPlanApartment | null): string {
    if (!a) return '';
    return a.apt_name || a.cadastral_id || `Unit ${a.su_id}`;
  }

  floorLabel(idx: number | null | undefined): string {
    if (idx == null) return '—';
    return this.plan?.floors[idx]?.name ?? `Floor ${idx}`;
  }

  aptColor(suId: number | null): string {
    if (suId == null) return '#e3e8ee';
    const i = this.apartments.findIndex((a) => a.su_id === suId);
    return APT_COLORS[(i < 0 ? suId : i) % APT_COLORS.length];
  }

  roomFill(r: PlanRoom): string {
    if (this.selected.has(r.room_id)) return '#ffc107';
    if (r.lsbu_su_id != null) return this.aptColor(r.lsbu_su_id);
    return '#e3e8ee';
  }

  roomStroke(r: PlanRoom): string {
    if (this.activeApt && r.lsbu_su_id === this.activeApt.su_id) return '#0d47a1';
    if (this.hoverRoomId === r.room_id) return '#1976d2';
    return '#546e7a';
  }

  roomStrokeWidth(r: PlanRoom): number {
    const base = this.vb.w / 900;
    if (this.activeApt && r.lsbu_su_id === this.activeApt.su_id) return base * 3.5;
    if (this.hoverRoomId === r.room_id) return base * 2.5;
    return base;
  }

  roomTitle(r: PlanRoom): string {
    const area = r.area_m2 != null ? ` · ${r.area_m2.toFixed(1)} m²` : '';
    const own = r.lsbu_su_id != null
      ? ` · in ${this.aptLabel(this.apartments.find((a) => a.su_id === r.lsbu_su_id) ?? null)}`
      : ' · unassigned';
    return `${r.name}${area}${own}`;
  }

  aptRoomCountOnFloor(a: FloorPlanApartment): number {
    return this.rooms.filter((r) => r.lsbu_su_id === a.su_id).length;
  }

  // ------------------------------------------------------------ data
  private load(first: boolean, keepAptId?: number | null): void {
    this.loading = true;
    this.errorMsg = '';
    this.cdr.markForCheck();
    qa('FloorPlan2D', 'load', { buildingSuId: this.data.buildingSuId });

    this.api.getFloorPlan(this.data.buildingSuId).subscribe({
      next: (res) => {
        this.plan = res;
        this.apartments = res.apartments ?? [];
        this.computeHomeView(res);
        if (first) this.floorIdx = this.pickInitialFloor(res);
        this.floorIdx = Math.min(Math.max(this.floorIdx, 0), Math.max(res.floors.length - 1, 0));
        this.buildRooms();
        this.selected.clear();
        const keep = keepAptId ?? this.activeApt?.su_id ?? null;
        this.activeApt = keep != null ? this.apartments.find((a) => a.su_id === keep) ?? null : null;
        if (this.targetAptId != null && !this.apartments.some((a) => a.su_id === this.targetAptId)) {
          this.targetAptId = null;
        }
        this.loading = false;
        qa('FloorPlan2D', 'loaded', {
          floors: res.floors.length,
          apartments: this.apartments.length,
          floor: this.floorIdx,
        });
        this.cdr.markForCheck();
      },
      error: (err) => {
        this.loading = false;
        this.errorMsg = err?.error?.error || 'Could not load the floor plan.';
        qaErr('FloorPlan2D', `load FAILED (HTTP ${err?.status})`, err?.error ?? err);
        this.cdr.markForCheck();
      },
    });
  }

  private pickInitialFloor(res: FloorPlanResponse): number {
    const d = this.data;
    if (d.floorIndex != null && res.floors[d.floorIndex]) return d.floorIndex;
    if (d.roomId) {
      const f = res.floors.find((fl) => fl.rooms.some((r) => r.room_id === d.roomId));
      if (f) return f.index;
    }
    if (d.hitZ != null) {
      // the floor whose height band contains the click, else the nearest below
      let best = 0;
      for (const f of res.floors) if (d.hitZ >= f.z_min - 0.3) best = f.index;
      return best;
    }
    return 0;
  }

  private computeHomeView(res: FloorPlanResponse): void {
    const e = res.extent ?? [0, 0, 10, 10];
    const w = Math.max(e[2] - e[0], 1);
    const h = Math.max(e[3] - e[1], 1);
    const m = Math.max(w, h) * 0.06;
    // y is flipped: plan y = -world y
    this.homeVb = { x: e[0] - m, y: -e[3] - m, w: w + 2 * m, h: h + 2 * m };
    this.vb = { ...this.homeVb };
    this.fontSize = Math.max(w, h) / 55;
  }

  private buildRooms(): void {
    const f = this.floor;
    this.rooms = (f?.rooms ?? []).map((r) => {
      const [lx, ly] = r.label ? [r.label[0], r.label[1]] : this.labelPoint(r.polygons);
      const width = r.label?.[2] ?? this.fontSize * 12;
      // ~0.55 em per character; never larger than the default size
      const fit = (width * 0.9) / Math.max(String(r.name).length * 0.55, 1);
      const labelSize = Math.max(Math.min(this.fontSize, fit), this.fontSize * 0.45);
      return { ...r, path: this.toPath(r.polygons), labelX: lx, labelY: -ly, labelSize };
    });
  }

  private toPath(polys: FloorPlanPolygon[]): string {
    const ring = (pts: [number, number][]) =>
      pts.length ? 'M' + pts.map(([x, y]) => `${x},${-y}`).join('L') + 'Z' : '';
    return polys.map((p) => ring(p.outer) + p.holes.map(ring).join('')).join('');
  }

  /** Area-weighted centroid of the largest outline (good enough for rectangles / L-shapes). */
  private labelPoint(polys: FloorPlanPolygon[]): [number, number] {
    let best: [number, number] = [0, 0];
    let bestA = -1;
    for (const p of polys) {
      const pts = p.outer;
      let a = 0, cx = 0, cy = 0;
      for (let i = 0; i < pts.length; i++) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[(i + 1) % pts.length];
        const c = x1 * y2 - x2 * y1;
        a += c;
        cx += (x1 + x2) * c;
        cy += (y1 + y2) * c;
      }
      if (Math.abs(a) < 1e-9) continue;
      if (Math.abs(a) > bestA) {
        bestA = Math.abs(a);
        best = [cx / (3 * a), cy / (3 * a)];
      }
    }
    return best;
  }

  // ------------------------------------------------------------ floors
  setFloor(idx: number): void {
    if (!this.plan || idx < 0 || idx >= this.plan.floors.length || idx === this.floorIdx) return;
    this.floorIdx = idx;
    this.selected.clear();
    this.buildRooms();
    qa('FloorPlan2D', 'floor', { floor: idx });
    this.cdr.markForCheck();
  }

  // ------------------------------------------------------------ room picking
  onRoomClick(r: PlanRoom, ev: MouseEvent): void {
    ev.stopPropagation();
    if (this.drag?.moved) return;
    if (r.lsbu_su_id != null) {
      // a room already in an apartment → focus that apartment
      const apt = this.apartments.find((a) => a.su_id === r.lsbu_su_id) ?? null;
      this.focusApartment(apt);
      return;
    }
    if (r.unit_su_id == null) {
      this.notify.showWarning('This room has no unit record, so it cannot be assigned.');
      return;
    }
    if (this.selected.has(r.room_id)) this.selected.delete(r.room_id);
    else this.selected.add(r.room_id);
    this.cdr.markForCheck();
  }

  selectAllUnassigned(): void {
    for (const r of this.rooms) if (r.unit_su_id != null && r.lsbu_su_id == null) this.selected.add(r.room_id);
    this.cdr.markForCheck();
  }

  clearSelection(): void {
    this.selected.clear();
    this.cdr.markForCheck();
  }

  focusApartment(apt: FloorPlanApartment | null): void {
    this.activeApt = this.activeApt?.su_id === apt?.su_id ? null : apt;
    if (this.activeApt) {
      this.targetAptId = this.activeApt.su_id;
      this.mode = 'existing';
      // jump to the floor the apartment is on when none of its rooms are here
      const here = this.rooms.some((r) => r.lsbu_su_id === this.activeApt!.su_id);
      if (!here && this.activeApt.floor_no != null) this.setFloor(this.activeApt.floor_no);
    }
    this.cdr.markForCheck();
  }

  /** Show the apartment in the side panel's Building tab (layer 12 record). */
  openInSidePanel(apt: FloorPlanApartment): void {
    this.sidebarService.setSidebarState(false);
    const info: SelectedFeatureInfo = { featureId: apt.su_id, layerId: 12 };
    this.drawService._selectedFeatureInfo.next([info]);
    this.notify.showInfo(`${this.aptLabel(apt)} opened in the side panel.`);
  }

  // ------------------------------------------------------------ pan / zoom / box
  private toPlan(ev: MouseEvent): { x: number; y: number } {
    const svg = this.svgEl?.nativeElement;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    // preserveAspectRatio="xMidYMid meet": uniform scale, centred
    const s = Math.max(this.vb.w / rect.width, this.vb.h / rect.height);
    const ox = this.vb.x + this.vb.w / 2 - (rect.width * s) / 2;
    const oy = this.vb.y + this.vb.h / 2 - (rect.height * s) / 2;
    return { x: ox + (ev.clientX - rect.left) * s, y: oy + (ev.clientY - rect.top) * s };
  }

  onWheel(ev: WheelEvent): void {
    ev.preventDefault();
    const p = this.toPlan(ev);
    const k = ev.deltaY > 0 ? 1.15 : 1 / 1.15;
    const w = Math.min(Math.max(this.vb.w * k, this.homeVb.w / 20), this.homeVb.w * 4);
    const ratio = w / this.vb.w;
    this.vb = {
      x: p.x - (p.x - this.vb.x) * ratio,
      y: p.y - (p.y - this.vb.y) * ratio,
      w,
      h: this.vb.h * ratio,
    };
    this.cdr.markForCheck();
  }

  onPointerDown(ev: MouseEvent): void {
    if (ev.button !== 0) return;
    this.drag = { sx: ev.clientX, sy: ev.clientY, vx: this.vb.x, vy: this.vb.y, box: ev.shiftKey, moved: false };
    if (ev.shiftKey) {
      const p = this.toPlan(ev);
      this.box = { x: p.x, y: p.y, w: 0, h: 0 };
    }
  }

  onPointerMove(ev: MouseEvent): void {
    const d = this.drag;
    if (!d) return;
    if (Math.abs(ev.clientX - d.sx) + Math.abs(ev.clientY - d.sy) > 4) d.moved = true;
    if (!d.moved) return;
    if (d.box && this.box) {
      const p = this.toPlan(ev);
      this.box = { ...this.box, w: p.x - this.box.x, h: p.y - this.box.y };
    } else {
      const svg = this.svgEl?.nativeElement;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      const s = Math.max(this.vb.w / rect.width, this.vb.h / rect.height);
      this.vb = { ...this.vb, x: d.vx - (ev.clientX - d.sx) * s, y: d.vy - (ev.clientY - d.sy) * s };
    }
    this.cdr.markForCheck();
  }

  onPointerUp(): void {
    const d = this.drag;
    if (d?.box && this.box && d.moved) {
      const x0 = Math.min(this.box.x, this.box.x + this.box.w);
      const x1 = Math.max(this.box.x, this.box.x + this.box.w);
      const y0 = Math.min(this.box.y, this.box.y + this.box.h);
      const y1 = Math.max(this.box.y, this.box.y + this.box.h);
      let n = 0;
      for (const r of this.rooms) {
        if (r.unit_su_id == null || r.lsbu_su_id != null) continue;
        if (r.labelX >= x0 && r.labelX <= x1 && r.labelY >= y0 && r.labelY <= y1) {
          this.selected.add(r.room_id);
          n++;
        }
      }
      qa('FloorPlan2D', 'box select', { added: n });
    }
    this.box = null;
    // let the click handler see `moved`, then clear
    setTimeout(() => (this.drag = null));
    this.cdr.markForCheck();
  }

  resetView(): void {
    this.vb = { ...this.homeVb };
    this.cdr.markForCheck();
  }

  get viewBox(): string {
    return `${this.vb.x} ${this.vb.y} ${this.vb.w} ${this.vb.h}`;
  }

  get boxRect() {
    if (!this.box) return null;
    return {
      x: Math.min(this.box.x, this.box.x + this.box.w),
      y: Math.min(this.box.y, this.box.y + this.box.h),
      w: Math.abs(this.box.w),
      h: Math.abs(this.box.h),
    };
  }

  // ------------------------------------------------------------ save
  private selectedUnitIds(): number[] {
    return this.selectedRooms.map((r) => r.unit_su_id).filter((x): x is number => x != null);
  }

  createApartment(): void {
    const unitSuIds = this.selectedUnitIds();
    if (unitSuIds.length === 0) {
      this.notify.showWarning('Pick at least one unassigned room on the plan first.');
      return;
    }
    if (this.isNewPrivate && !this.newCadastral.trim()) {
      this.notify.showWarning('A cadastral ID is required for a private apartment.');
      return;
    }
    const payload = {
      buildingSuId: this.data.buildingSuId,
      unitSuIds,
      buildingUnitType: this.newType,
      cadastralId: this.isNewPrivate ? this.newCadastral.trim() : undefined,
      aptName: this.newName.trim() || undefined,
    };
    this.saving = true;
    this.cdr.markForCheck();
    qa('FloorPlan2D', 'create apartment', payload);
    this.api.composeLsbu(payload).subscribe({
      next: (res) => {
        this.saving = false;
        this.dirty = true;
        const label = payload.aptName || payload.cadastralId || this.newType;
        const area = res?.floor_area != null ? ` · ${Number(res.floor_area).toFixed(1)} m²` : '';
        this.notify.showSuccess(`Apartment ${label} created (${unitSuIds.length} rooms${area}).`);
        this.newCadastral = '';
        this.newName = '';
        this.afterSave(res?.lsbu_su_id ?? null);
      },
      error: (err) => this.saveFailed('create', err),
    });
  }

  addToApartment(): void {
    const apt = this.targetApt;
    const unitSuIds = this.selectedUnitIds();
    if (!apt) {
      this.notify.showWarning('Choose the apartment to add the rooms to.');
      return;
    }
    if (unitSuIds.length === 0) {
      this.notify.showWarning('Pick at least one unassigned room on the plan first.');
      return;
    }
    const payload = { buildingSuId: this.data.buildingSuId, lsbuSuId: apt.su_id, unitSuIds };
    this.saving = true;
    this.cdr.markForCheck();
    qa('FloorPlan2D', 'assign', payload);
    this.api.assignUnitsToLsbu(payload).subscribe({
      next: () => {
        this.saving = false;
        this.dirty = true;
        this.notify.showSuccess(`Added ${unitSuIds.length} room(s) to ${this.aptLabel(apt)}.`);
        this.afterSave(apt.su_id);
      },
      error: (err) => this.saveFailed('assign', err),
    });
  }

  private saveFailed(what: string, err: any): void {
    this.saving = false;
    qaErr('FloorPlan2D', `${what} FAILED (HTTP ${err?.status})`, err?.error ?? err);
    this.notify.showError(err?.error?.error || err?.error?.detail || 'Saving failed.');
    this.cdr.markForCheck();
  }

  /** Reload the plan and refresh the side panel's Building tab. */
  private afterSave(aptSuId: number | null): void {
    this.load(false, aptSuId);
    this.refreshSidePanel();
  }

  private refreshSidePanel(): void {
    this.sidebarService.setSidebarState(false);
    const info: SelectedFeatureInfo = { featureId: this.data.buildingSuId, layerId: 3 };
    this.drawService._selectedFeatureInfo.next([info]);
  }

  close(): void {
    this.dialogRef.close(this.dirty);
  }
}
