import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Delete,
  UseInterceptors,
  ClassSerializerInterceptor,
} from '@nestjs/common';
import { UserService } from './user.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateUserRoleDto } from './dto/update-user-role.dto';
import { AuthUser, Role } from 'src/types';
import { Roles } from 'src/decorators/role.decorator';
import { IdParam } from 'src/decorators/id-param.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';

@Controller('user')
@UseInterceptors(ClassSerializerInterceptor)
export class UserController {
  constructor(private readonly userService: UserService) {}

  @Post()
  @Roles(Role.ADMIN)
  create(@Body() createUserDto: CreateUserDto) {
    return this.userService.create(createUserDto);
  }

  @Get()
  @Roles(Role.ADMIN)
  findAll() {
    return this.userService.findAll();
  }

  // Declared before ':id' so 'me' is not matched as an id.
  @Get('me')
  findMe(@CurrentUser() requester: AuthUser) {
    return this.userService.findOne(requester.id);
  }

  @Get(':id')
  findOne(@IdParam() id: number, @CurrentUser() requester: AuthUser) {
    return this.userService.findOneAsRequester(id, requester);
  }

  @Patch(':id/role')
  @Roles(Role.ADMIN)
  setRole(@IdParam() id: number, @Body() dto: UpdateUserRoleDto) {
    return this.userService.setRole(id, dto.isAdmin);
  }

  @Patch(':id')
  @Roles(Role.ADMIN)
  update(@IdParam() id: number, @Body() updateUserDto: UpdateUserDto) {
    return this.userService.update(id, updateUserDto);
  }

  @Delete(':id')
  @Roles(Role.ADMIN)
  remove(@IdParam() id: number) {
    return this.userService.remove(id);
  }
}
