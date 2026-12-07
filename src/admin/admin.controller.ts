import {
  ClassSerializerInterceptor,
  Controller,
  Get,
  Query,
  UseInterceptors,
} from '@nestjs/common';
import { Role } from 'src/types';
import { Roles } from 'src/decorators/role.decorator';
import { AdminService } from './admin.service';
import { FindAdminReservationsQueryDto } from './dto/find-admin-reservations-query.dto';
import { ReportRangeQueryDto } from './dto/report-range-query.dto';
import { RevenueReportQueryDto } from './dto/revenue-report-query.dto';

// Admin-only reporting. No throttling: every route needs an admin JWT.
@Controller('admin')
@Roles(Role.ADMIN)
@UseInterceptors(ClassSerializerInterceptor)
export class AdminController {
  constructor(private readonly adminService: AdminService) {}

  @Get('reservations')
  findReservations(@Query() query: FindAdminReservationsQueryDto) {
    return this.adminService.findReservations(query);
  }

  @Get('reports/showtimes')
  showtimeReport(@Query() query: ReportRangeQueryDto) {
    return this.adminService.showtimeReport(query);
  }

  @Get('reports/revenue')
  revenueReport(@Query() query: RevenueReportQueryDto) {
    return this.adminService.revenueReport(query);
  }
}
