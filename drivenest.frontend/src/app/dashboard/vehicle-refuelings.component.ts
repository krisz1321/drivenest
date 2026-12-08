import { Component, DestroyRef, ElementRef, EventEmitter, Injector, Input, OnInit, Output, ViewChild, afterNextRender, inject } from '@angular/core';
import { AbstractControl, FormBuilder, FormControl, ReactiveFormsModule, Validators } from '@angular/forms';
import { HttpErrorResponse } from '@angular/common/http';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { finalize } from 'rxjs';
import { Vehicle } from '../services/vehicle.service';
import { Refueling, RefuelingService, currentTime, shortTime, toApiTime, today } from '../services/refueling.service';

const integer = (control: AbstractControl) => control.value === null || Number.isInteger(control.value) ? null : { integer: true };
const precision = (digits: number) => (control: AbstractControl) => control.value === null
  || (Number.isFinite(control.value) && Number(control.value.toFixed(digits)) === control.value) ? null : { precision: true };
// Az üres dátum nem hiba: mentéskor a mai nap kerül bele.
const validDate = (control: AbstractControl) => {
  const value: string = control.value;
  if (!value) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && value > '0001-01-01' && Number.isFinite(date.getTime())
    && date.toISOString().slice(0, 10) === value ? null : { date: true };
};

@Component({
  selector: 'app-vehicle-refuelings', standalone: true, imports: [ReactiveFormsModule],
  templateUrl: './vehicle-refuelings.component.html', styleUrl: './vehicle-refuelings.component.scss'
})
export class VehicleRefuelingsComponent implements OnInit {
  @Input({ required: true }) vehicle!: Vehicle;
  @Input() currency = 'HUF';
  // Mentés/törlés után jelez, hogy a szülő újratölthesse a jármű óraállását.
  @Output() changed = new EventEmitter<void>();
  @ViewChild('refuelingDialog') dialog!: ElementRef<HTMLDialogElement>;
  private readonly api = inject(RefuelingService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  entries: Refueling[] = [];
  loading = false;
  saving = false;
  loadError = '';
  errors: string[] = [];
  message = '';
  mode: 'create' | 'edit' | 'delete' = 'create';
  target: Refueling | null = null;
  submitted = false;
  readonly shortTime = shortTime;
  readonly form = inject(FormBuilder).nonNullable.group({
    date: ['', validDate],
    time: [''],
    odometerKm: [0, [Validators.required, Validators.min(0), Validators.max(2147483647), integer]],
    liters: [0, [Validators.required, Validators.min(0.001), Validators.max(999999.999), precision(3)]],
    totalAmount: [0, [Validators.required, Validators.min(0), Validators.max(9999999999.99), precision(2)]],
    isFullTank: [true]
  });
  // Egységár: ebből vagy a végösszegből számoljuk a másikat (mint a Tankolások oldalon)
  readonly unitPriceControl = new FormControl<number | null>(0, [Validators.required, Validators.min(0),
    control => control.value === null || Number.isFinite(control.value) ? null : { finite: true }]);
  private priceSource: 'total' | 'unit' = 'total';
  constructor() {
    this.form.controls.totalAmount.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      this.priceSource = 'total';
      this.calculatePrice();
    });
    this.unitPriceControl.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      this.priceSource = 'unit';
      this.calculatePrice();
    });
    this.form.controls.liters.valueChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.calculatePrice());
  }
  private calculatePrice() {
    const liters = this.form.controls.liters.value;
    if (this.priceSource === 'unit') {
      const price = this.unitPriceControl.value;
      if (typeof price !== 'number' || !Number.isFinite(price) || price < 0) return;
      const total = typeof liters === 'number' && Number.isFinite(liters) && liters > 0
        ? Number((price * liters).toFixed(2)) : 0;
      this.form.controls.totalAmount.setValue(total, { emitEvent: false });
    } else {
      const total = this.form.controls.totalAmount.value;
      if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return;
      this.unitPriceControl.setValue(typeof liters === 'number' && Number.isFinite(liters) && liters > 0
        ? Number((total / liters).toFixed(2)) : 0, { emitEvent: false });
    }
  }
  get title() { return this.mode === 'create' ? 'Tankolás rögzítése' : this.mode === 'edit' ? 'Tankolás szerkesztése' : 'Tankolás törlése'; }
  get unit() { return this.currency === 'HUF' ? 'Ft' : this.currency; }
  get monthlyTotal() {
    const month = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Budapest' }).slice(0, 7);
    return this.entries.filter(e => e.date.startsWith(month)).reduce((total, e) => total + e.totalAmount, 0);
  }
  number(value: number, digits = 2) { return value.toLocaleString('hu-HU', { maximumFractionDigits: digits }); }
  // Hibát csak mentési próbálkozás után mutatunk
  invalid(field: keyof typeof this.form.controls) { return this.submitted && this.form.controls[field].invalid; }
  get priceInvalid() { return this.submitted && this.unitPriceControl.invalid; }
  ngOnInit() { this.load(); }
  load() {
    if (this.loading || this.saving) return;
    this.loading = true;
    this.loadError = '';
    this.api.list(this.vehicle.id).pipe(takeUntilDestroyed(this.destroyRef), finalize(() => this.loading = false)).subscribe({
      next: entries => this.entries = this.sorted(entries),
      error: () => this.loadError = 'A tankolásokat nem sikerült betölteni. Próbáld újra.'
    });
  }
  open(mode: 'create' | 'edit' | 'delete', entry: Refueling | null = null) {
    if (this.saving || this.loading || (mode !== 'create' && (!entry || entry.vehicleId !== this.vehicle.id))) return;
    this.mode = mode;
    this.submitted = false;
    this.target = entry;
    this.errors = [];
    this.form.reset({ date: today(), time: currentTime(),
      odometerKm: this.vehicle.currentKm, liters: 0, totalAmount: 0, isFullTank: true }, { emitEvent: false });
    if (entry) {
      this.form.patchValue({ ...entry, time: shortTime(entry.time) }, { emitEvent: false });
      this.priceSource = 'total';
    } else {
      // Új tankolásnál a legutóbbi tankolás egységára kerül be alapból (a lista legfrissebb elöl).
      const last = this.entries.find(e => e.liters > 0);
      this.priceSource = 'unit';
      this.unitPriceControl.setValue(last ? Number((last.totalAmount / last.liters).toFixed(2)) : 0, { emitEvent: false });
    }
    this.calculatePrice();
    this.dialog.nativeElement.showModal();
  }
  close() { if (!this.saving) this.dialog.nativeElement.close(); }
  cancel(event: Event) { event.preventDefault(); this.close(); }
  save() {
    if (this.saving) return;
    this.errors = [];
    this.submitted = true;
    if (this.form.invalid || this.unitPriceControl.invalid) {
      // az első hibás mezőre ugrunk, amint kirajzolódott
      afterNextRender(() => this.dialog.nativeElement.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), { injector: this.injector });
      return;
    }
    const { date, time, ...rest } = this.form.getRawValue();
    // Üres mezőnél az aktuális dátum/idő; szerkesztéskor az üres idő a korábbi értéket tartja meg.
    const body = { ...rest, date: date || today(),
      time: time ? toApiTime(time) : this.mode === 'edit' ? this.target?.time ?? null : toApiTime(currentTime()) };
    this.saving = true;
    const request = this.mode === 'edit' && this.target
      ? this.api.update(this.vehicle.id, this.target.id, body) : this.api.create(this.vehicle.id, body);
    request.pipe(takeUntilDestroyed(this.destroyRef), finalize(() => this.saving = false)).subscribe({
      next: entry => {
        this.entries = this.sorted([...this.entries.filter(e => e.id !== entry.id), entry]);
        this.message = 'A tankolást mentettük.';
        this.dialog.nativeElement.close();
        this.changed.emit();
      }, error: (error: HttpErrorResponse) => this.showError(error)
    });
  }
  remove() {
    if (this.saving || !this.target) return;
    const id = this.target.id;
    this.saving = true;
    this.errors = [];
    this.api.delete(this.vehicle.id, id).pipe(takeUntilDestroyed(this.destroyRef), finalize(() => this.saving = false)).subscribe({
      next: () => {
        this.entries = this.entries.filter(e => e.id !== id);
        this.message = 'A tankolást töröltük.';
        this.dialog.nativeElement.close();
        this.changed.emit();
      }, error: (error: HttpErrorResponse) => this.showError(error)
    });
  }
  private sorted(entries: Refueling[]) {
    return [...entries].sort((a, b) => b.date.localeCompare(a.date) || (b.time ?? '').localeCompare(a.time ?? '')
      || b.odometerKm - a.odometerKm || b.id - a.id);
  }
  private showError(error: HttpErrorResponse) {
    const details = error.error?.errors;
    const messages = details && typeof details === 'object'
      ? Object.values(details).flat().filter((value): value is string => typeof value === 'string') : [];
    this.errors = messages.length ? messages : [error.status === 404
      ? 'A jármű vagy tankolás már nem érhető el. Zárd be az ablakot, és frissítsd az adatokat.'
      : error.status === 409 ? 'Az adatok időközben megváltoztak. Frissítsd őket, majd próbáld újra.'
      : 'A művelet nem sikerült. Ellenőrizd a kapcsolatot, majd próbáld újra.'];
  }
}
