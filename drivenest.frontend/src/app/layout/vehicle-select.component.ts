import { Component, EventEmitter, Input, Output, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Vehicle } from '../services/vehicle.service';
import { SelectedVehicleService } from '../services/selected-vehicle.service';

// Autóválasztó a felső sorban
@Component({
  selector: 'app-vehicle-select',
  standalone: true,
  imports: [FormsModule],
  templateUrl: './vehicle-select.component.html',
  styleUrl: './vehicle-select.component.scss'
})
export class VehicleSelectComponent {
  private readonly selected = inject(SelectedVehicleService);
  @Input() vehicles: Vehicle[] = [];
  @Input() value = 0;
  @Input() showAll = false; // legyen-e "Összes jármű" lehetőség
  @Output() picked = new EventEmitter<number>();

  choose(id: number) {
    if (id) this.selected.select(id);
    this.picked.emit(id);
  }
}
