import { Component, DestroyRef, ElementRef, OnInit, ViewChild, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { Subscription, finalize, forkJoin } from 'rxjs';
import { AppShellComponent } from '../layout/app-shell.component';
import { VehicleSelectComponent } from '../layout/vehicle-select.component';
import { ProfileService } from '../services/profile.service';
import { Vehicle, VehicleService } from '../services/vehicle.service';
import { SelectedVehicleService } from '../services/selected-vehicle.service';
import { ConsumptionSegment, MonthlyStats, StatsService, StatsSummary } from '../services/stats.service';
import { RefuelingService } from '../services/refueling.service';
import { ServiceRecordService } from '../services/service-record.service';
import { ExpenseService } from '../services/expense.service';
import {
  KM_PER_MILE, LITERS_PER_GALLON, consumptionLabel, currencyLabel, distanceLabel, toConsumption, toDistance, toVolume, volumeLabel
} from '../shared/units';
import {
  ArcElement, BarController, BarElement, CategoryScale, Chart, DoughnutController, LineController, LineElement, LinearScale,
  PointElement, Tooltip
} from 'chart.js';

Chart.register(DoughnutController, ArcElement, LineController, LineElement, PointElement, BarController, BarElement,
  CategoryScale, LinearScale, Tooltip);

// Diagramszínek (a kategóriák mindenhol ugyanazt a színt kapják)
const COLORS = { refueling: '#d9943b', service: '#2a78d6', expense: '#1baf7a', distance: '#e87ba4' };
// Rács, felirat és keret a téma színeiből jön (világos/sötét)
const themeColor = (canvas: HTMLCanvasElement, name: string) => getComputedStyle(canvas).getPropertyValue(name).trim();
const DAY_MS = 24 * 60 * 60 * 1000;

// Egy óraállás a futás diagramhoz
interface Reading {
  date: string;
  km: number;
  type: string;
}

@Component({
  selector: 'app-statistics-page',
  standalone: true,
  imports: [FormsModule, RouterLink, AppShellComponent, VehicleSelectComponent],
  templateUrl: './statistics-page.component.html',
  styleUrl: './statistics-page.component.scss'
})
export class StatisticsPageComponent implements OnInit {
  private readonly vehicleApi = inject(VehicleService);
  private readonly statsApi = inject(StatsService);
  private readonly refuelingApi = inject(RefuelingService);
  private readonly serviceApi = inject(ServiceRecordService);
  private readonly expenseApi = inject(ExpenseService);
  private readonly profile = inject(ProfileService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly selected = inject(SelectedVehicleService);
  private readonly vehicleId$ = toObservable(this.selected.vehicleId);

  vehicles: Vehicle[] = [];
  vehicleId = 0;
  summary: StatsSummary | null = null;
  segments: ConsumptionSegment[] = [];
  months: MonthlyStats[] = [];
  readings: Reading[] = [];

  readonly periods = [
    { value: 'month', label: 'Ez a hónap' },
    { value: '30days', label: 'Elmúlt 30 nap' },
    { value: 'year', label: 'Idei év' },
    { value: 'all', label: 'Összes' }
  ];
  period = 'all';

  loading = false;
  loadingSummary = false;
  loadError = '';
  private summarySub?: Subscription;
  private costChart?: Chart<'doughnut'>;
  private trendChart?: Chart<'line'>;
  private distanceChart?: Chart<'bar'>;
  private monthlyCostChart?: Chart<'bar'>;
  private odometerChart?: Chart<'line'>;

  // A canvas csak akkor létezik, ha van adat, ezért itt hozzuk létre / dobjuk el a diagramot.
  @ViewChild('costChart') set costCanvas(canvas: ElementRef<HTMLCanvasElement> | undefined) {
    this.costChart?.destroy();
    this.costChart = canvas ? this.createCostChart(canvas.nativeElement) : undefined;
  }

  @ViewChild('trendChart') set trendCanvas(canvas: ElementRef<HTMLCanvasElement> | undefined) {
    this.trendChart?.destroy();
    this.trendChart = canvas ? this.createTrendChart(canvas.nativeElement) : undefined;
  }

  @ViewChild('distanceChart') set distanceCanvas(canvas: ElementRef<HTMLCanvasElement> | undefined) {
    this.distanceChart?.destroy();
    this.distanceChart = canvas ? this.createDistanceChart(canvas.nativeElement) : undefined;
  }

  @ViewChild('monthlyCostChart') set monthlyCostCanvas(canvas: ElementRef<HTMLCanvasElement> | undefined) {
    this.monthlyCostChart?.destroy();
    this.monthlyCostChart = canvas ? this.createMonthlyCostChart(canvas.nativeElement) : undefined;
  }

  @ViewChild('odometerChart') set odometerCanvas(canvas: ElementRef<HTMLCanvasElement> | undefined) {
    this.odometerChart?.destroy();
    this.odometerChart = canvas ? this.createOdometerChart(canvas.nativeElement) : undefined;
  }

  ngOnInit() {
    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    Chart.defaults.locale = 'hu-HU';
    this.load();
    // Mobilon a fejlécben választott autó: ha ott váltanak, itt is újratöltünk.
    this.vehicleId$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(id => {
      if (this.vehicles.length && id && id !== this.vehicleId) {
        this.vehicleId = id;
        this.loadSummary();
      }
    });
    this.destroyRef.onDestroy(() => {
      this.costChart?.destroy();
      this.trendChart?.destroy();
      this.distanceChart?.destroy();
      this.monthlyCostChart?.destroy();
      this.odometerChart?.destroy();
    });
  }

  load() {
    if (this.loading) return;
    this.loading = true;
    this.loadError = '';

    forkJoin({
      vehicles: this.vehicleApi.list(),
      profile: this.profile.load()
    }).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.loading = false)
    ).subscribe({
      next: result => {
        this.vehicles = result.vehicles;
        this.vehicleId = this.selected.pick(this.vehicles)?.id ?? 0;
        this.loadSummary();
      },
      error: () => this.loadError = 'Az adatokat nem sikerült betölteni. Próbáld újra.'
    });
  }

  // Asztalon az oldal saját választója is a közös kiválasztást állítja.
  chooseVehicle(id: number) {
    this.vehicleId = id;
    this.loadSummary();
  }

  // Járműváltáskor a régi kérést eldobjuk, hogy ne az jöjjön meg később.
  loadSummary() {
    this.summarySub?.unsubscribe();
    this.summary = null;
    this.segments = [];
    this.months = [];
    this.readings = [];
    if (!this.vehicleId) return;

    this.loadingSummary = true;
    this.loadError = '';
    const range = this.range();
    this.summarySub = forkJoin({
      summary: this.statsApi.summary(this.vehicleId, range.from, range.to),
      consumption: this.statsApi.consumption(this.vehicleId),
      months: this.statsApi.monthly(this.vehicleId, range.from, range.to),
      refuelings: this.refuelingApi.list(this.vehicleId),
      services: this.serviceApi.list(this.vehicleId),
      expenses: this.expenseApi.list(this.vehicleId)
    }).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.loadingSummary = false)
    ).subscribe({
      next: result => {
        this.summary = result.summary;
        this.months = result.months;
        // Az összes óraállás időrendben, csak a kiválasztott időszakból
        this.readings = [
          ...result.refuelings.map(r => ({ date: r.date, km: r.odometerKm, type: 'Tankolás' })),
          ...result.services.map(s => ({ date: s.date, km: s.odometerKm, type: 'Szerviz' })),
          ...result.expenses.map(e => ({ date: e.date, km: e.odometerKm, type: 'Egyéb kiadás' }))
        ]
          .filter(r => (!range.from || r.date >= range.from) && r.date <= range.to)
          .sort((a, b) => a.date.localeCompare(b.date) || a.km - b.km);
        // Ugyanúgy, mint a backendnél: az időszakban lezárult szakaszok számítanak
        this.segments = result.consumption.segments
          .filter(s => (!range.from || s.endDate >= range.from) && s.endDate <= range.to);
      },
      error: () => this.loadError = 'A statisztikát nem sikerült betölteni. Próbáld újra.'
    });
  }

  // A kiválasztott időszak kezdete és vége (yyyy-MM-dd), magyar idő szerint
  private range() {
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Budapest' });
    switch (this.period) {
      case 'month': return { from: today.slice(0, 7) + '-01', to: today };
      case 'year': return { from: today.slice(0, 4) + '-01-01', to: today };
      case '30days': {
        const start = new Date(today + 'T00:00:00Z');
        start.setUTCDate(start.getUTCDate() - 29);
        return { from: start.toISOString().slice(0, 10), to: today };
      }
      default: return { from: undefined, to: today };
    }
  }

  // Költségmegoszlás sávokhoz és a fánkdiagramhoz
  get costs() {
    if (!this.summary) return [];
    return [
      { label: 'Tankolás', amount: this.summary.refuelingCost, color: COLORS.refueling },
      { label: 'Szerviz', amount: this.summary.serviceCost, color: COLORS.service },
      { label: 'Egyéb kiadás', amount: this.summary.expenseCost, color: COLORS.expense }
    ];
  }

  private createCostChart(canvas: HTMLCanvasElement) {
    const costs = this.costs;
    return new Chart(canvas, {
      type: 'doughnut',
      data: {
        labels: costs.map(c => c.label),
        datasets: [{
          data: costs.map(c => c.amount),
          backgroundColor: costs.map(c => c.color),
          borderColor: themeColor(canvas, '--color-surface'),
          borderWidth: 2
        }]
      },
      options: {
        cutout: '65%',
        maintainAspectRatio: false,
        plugins: {
          tooltip: {
            callbacks: {
              label: item => ` ${this.number(item.parsed)} ${this.unit} (${this.number(this.percent(item.parsed), 1)}%)`
            }
          }
        }
      }
    });
  }

  percent(amount: number) {
    return this.summary?.totalCost ? amount / this.summary.totalCost * 100 : 0;
  }

  distance(km: number) {
    return toDistance(km, this.profile.preferences().distanceUnit);
  }

  // A backend km-ben számol, mérföldnél át kell váltani.
  costPerDistance(costPerKm: number | null) {
    if (costPerKm === null) return null;
    return this.profile.preferences().distanceUnit === 'mi' ? costPerKm * KM_PER_MILE : costPerKm;
  }

  distancePerDay(kmPerDay: number | null) {
    if (kmPerDay === null) return null;
    return this.profile.preferences().distanceUnit === 'mi' ? kmPerDay / KM_PER_MILE : kmPerDay;
  }

  private createTrendChart(canvas: HTMLCanvasElement) {
    const values = this.segments.map(s => this.consumption(s.litersPer100Km));
    const average = this.consumption(this.summary?.averageLitersPer100Km ?? null);

    return new Chart(canvas, {
      type: 'line',
      data: {
        labels: this.segments.map(s => this.date(s.endDate)),
        datasets: [
          {
            label: 'Fogyasztás',
            data: values,
            borderColor: COLORS.refueling,
            backgroundColor: COLORS.refueling,
            borderWidth: 2,
            pointRadius: 4,
            pointHoverRadius: 6,
            pointBorderColor: themeColor(canvas, '--color-surface'),
            pointBorderWidth: 2
          },
          {
            label: 'Átlag',
            data: values.map(() => average),
            borderColor: themeColor(canvas, '--color-muted'),
            backgroundColor: themeColor(canvas, '--color-muted'),
            borderWidth: 1.5,
            borderDash: [6, 4],
            pointRadius: 0,
            pointHoverRadius: 0
          }
        ]
      },
      options: {
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        scales: this.axes(canvas, false),
        plugins: {
          tooltip: {
            callbacks: {
              label: item => ` ${item.dataset.label}: ${this.number(item.parsed.y, 2)} ${this.consumptionUnit}`,
              footer: items => {
                const s = this.segments[items[0].dataIndex];
                return `${this.number(this.distance(s.distanceKm))} ${this.distanceUnit}, ${this.number(this.volume(s.liters), 2)} ${this.volumeUnit}`;
              }
            }
          }
        }
      }
    });
  }

  private createDistanceChart(canvas: HTMLCanvasElement) {
    return new Chart(canvas, {
      type: 'bar',
      data: {
        labels: this.months.map(m => this.date(m.month)),
        datasets: [{
          label: 'Megtett táv',
          data: this.months.map(m => this.distance(m.distanceKm)),
          backgroundColor: COLORS.distance,
          borderRadius: 4,
          borderSkipped: 'bottom',
          maxBarThickness: 32
        }]
      },
      options: {
        maintainAspectRatio: false,
        scales: this.axes(canvas, false),
        plugins: {
          tooltip: {
            callbacks: {
              label: item => ` ${this.number(item.parsed.y)} ${this.distanceUnit}`
            }
          }
        }
      }
    });
  }

  // Egymásra rakott oszlopok, kategóriánként
  private createMonthlyCostChart(canvas: HTMLCanvasElement) {
    const surface = themeColor(canvas, '--color-surface');
    const dataset = (label: string, color: string, values: number[]) => ({
      label, data: values, backgroundColor: color, borderColor: surface, borderWidth: { top: 2 }, maxBarThickness: 32
    });

    return new Chart(canvas, {
      type: 'bar',
      data: {
        labels: this.months.map(m => this.date(m.month)),
        datasets: [
          dataset('Tankolás', COLORS.refueling, this.months.map(m => m.refuelingCost)),
          dataset('Szerviz', COLORS.service, this.months.map(m => m.serviceCost)),
          dataset('Egyéb kiadás', COLORS.expense, this.months.map(m => m.expenseCost))
        ]
      },
      options: {
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        scales: this.axes(canvas, true),
        plugins: {
          tooltip: {
            callbacks: {
              label: item => ` ${item.dataset.label}: ${this.number(item.parsed.y)} ${this.unit}`,
              footer: items => {
                const m = this.months[items[0].dataIndex];
                return `Összesen: ${this.number(m.refuelingCost + m.serviceCost + m.expenseCost)} ${this.unit}`;
              }
            }
          }
        }
      }
    });
  }

  // Óraállás az idő függvényében. Az x tengely napokban számol, így a tankolások közti idő arányos.
  private createOdometerChart(canvas: HTMLCanvasElement) {
    const day = (date: string) => Date.parse(date + 'T00:00:00Z') / DAY_MS;
    const toDate = (value: number) => new Date(value * DAY_MS).toISOString().slice(0, 10);
    const axes = this.axes(canvas, false);

    return new Chart(canvas, {
      type: 'line',
      data: {
        datasets: [{
          label: 'Óraállás',
          data: this.readings.map(r => ({ x: day(r.date), y: this.distance(r.km) })),
          borderColor: COLORS.distance,
          backgroundColor: COLORS.distance,
          borderWidth: 2,
          pointRadius: 4,
          pointHoverRadius: 6,
          pointBorderColor: themeColor(canvas, '--color-surface'),
          pointBorderWidth: 2,
          clip: false
        }]
      },
      options: {
        maintainAspectRatio: false,
        layout: { padding: { left: 8, right: 8 } },
        interaction: { mode: 'nearest', axis: 'x', intersect: false },
        scales: {
          x: { ...axes.x, type: 'linear', min: day(this.readings[0].date), max: day(this.readings[this.readings.length - 1].date), ticks: { ...axes.x.ticks, maxTicksLimit: canvas.parentElement!.clientWidth < 500 ? 3 : 6, includeBounds: false, callback: value => this.date(toDate(+value)) } },
          y: { ...axes.y, ticks: { ...axes.y.ticks, callback: value => this.number(+value) } }
        },
        plugins: {
          tooltip: {
            callbacks: {
              title: items => this.date(this.readings[items[0].dataIndex].date),
              label: item => ` ${this.number(item.parsed.y)} ${this.distanceUnit}`,
              footer: items => this.readings[items[0].dataIndex].type
            }
          }
        }
      }
    });
  }

  // Halvány rácsvonalak, az x tengelyen nincs rács
  private axes(canvas: HTMLCanvasElement, stacked: boolean) {
    const grid = themeColor(canvas, '--color-border');
    const muted = themeColor(canvas, '--color-muted');
    return {
      x: { stacked, grid: { display: false }, border: { color: grid }, ticks: { color: muted, maxRotation: 0, autoSkip: true } },
      y: { stacked, grid: { color: grid }, border: { display: false }, ticks: { color: muted, maxTicksLimit: 5 } }
    };
  }

  // "2026-04-25" -> "2026. 04. 25.", "2026-04" -> "2026. 04."
  private date(value: string) {
    return value.split('-').join('. ') + '.';
  }

  volume(liters: number | null) {
    return liters === null ? null : toVolume(liters, this.profile.preferences().volumeUnit);
  }

  pricePerVolume(pricePerLiter: number | null) {
    if (pricePerLiter === null) return null;
    return this.profile.preferences().volumeUnit === 'gal' ? pricePerLiter * LITERS_PER_GALLON : pricePerLiter;
  }

  // km/l-nél és mpg-nél a legjobb a legnagyobb szám, de a backend l/100 km-ben adja, így ez is jó marad.
  consumption(litersPer100Km: number | null) {
    return litersPer100Km === null ? null : toConsumption(litersPer100Km, this.profile.preferences().consumptionUnit);
  }

  get unit() {
    return currencyLabel(this.profile.preferences().currency);
  }

  get distanceUnit() {
    return distanceLabel(this.profile.preferences().distanceUnit);
  }

  get volumeUnit() {
    return volumeLabel(this.profile.preferences().volumeUnit);
  }

  get consumptionUnit() {
    return consumptionLabel(this.profile.preferences().consumptionUnit);
  }

  number(value: number | null, digits = 0) {
    return value === null ? '—' : value.toLocaleString('hu-HU', { maximumFractionDigits: digits });
  }
}
