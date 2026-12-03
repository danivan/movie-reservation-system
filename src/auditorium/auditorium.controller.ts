import {
  Body,
  ClassSerializerInterceptor,
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  UseInterceptors,
} from '@nestjs/common';
import { AuditoriumService } from './auditorium.service';
import { CreateAuditoriumDto } from './dto/create-auditorium.dto';
import { UpdateAuditoriumDto } from './dto/update-auditorium.dto';
import { Role } from 'src/types';
import { Roles } from 'src/decorators/role.decorator';
import { Public } from 'src/decorators/public.decorator';
import { IdParam } from 'src/decorators/id-param.decorator';

@Controller('auditorium')
@UseInterceptors(ClassSerializerInterceptor)
export class AuditoriumController {
  constructor(private readonly auditoriumService: AuditoriumService) {}

  @Post()
  @Roles(Role.ADMIN)
  create(@Body() createAuditoriumDto: CreateAuditoriumDto) {
    return this.auditoriumService.create(createAuditoriumDto);
  }

  @Get()
  @Public()
  findAll() {
    return this.auditoriumService.findAll();
  }

  @Get(':id')
  @Public()
  findOne(@IdParam() id: number) {
    return this.auditoriumService.findOne(id);
  }

  @Patch(':id')
  @Roles(Role.ADMIN)
  update(
    @IdParam() id: number,
    @Body() updateAuditoriumDto: UpdateAuditoriumDto,
  ) {
    return this.auditoriumService.update(id, updateAuditoriumDto);
  }

  @Delete(':id')
  @Roles(Role.ADMIN)
  remove(@IdParam() id: number) {
    return this.auditoriumService.remove(id);
  }
}
