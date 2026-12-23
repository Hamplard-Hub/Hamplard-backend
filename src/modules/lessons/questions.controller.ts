import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { QuestionsService } from './questions.service';
import { CreateQuestionDto } from './dto/create-question.dto';
import { CreateAnswerDto } from './dto/create-answer.dto';
import { UpdateQuestionDto } from './dto/update-question.dto';
import { UpdateAnswerDto } from './dto/update-answer.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UserRole } from '@prisma/client';

import { PaginationQueryDto } from '../../common/dto/pagination.dto';

@ApiTags('lesson-qa')
@Controller()
export class QuestionsController {
  constructor(private readonly questionsService: QuestionsService) {}

  @Post('lessons/:lessonId/questions')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Ask a question on a lesson' })
  async createQuestion(
    @Param('lessonId') lessonId: string,
    @CurrentUser() user: { id: string; role: UserRole },
    @Body() dto: CreateQuestionDto,
  ) {
    return this.questionsService.createQuestion(
      lessonId,
      user.id,
      user.role,
      dto,
    );
  }

  @Get('lessons/:lessonId/questions')
  @ApiOperation({ summary: 'List questions for a lesson (paginated)' })
  async getQuestions(
    @Param('lessonId') lessonId: string,
    @Query() pagination: PaginationQueryDto,
  ) {
    return this.questionsService.getQuestionsByLesson(
      lessonId,
      pagination.page,
      pagination.limit,
    );
  }

  @Patch('questions/:id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Edit your own question' })
  async updateQuestion(
    @Param('id') questionId: string,
    @CurrentUser() user: { id: string; role: UserRole },
    @Body() dto: UpdateQuestionDto,
  ) {
    return this.questionsService.updateQuestion(questionId, user.id, dto);
  }

  @Delete('questions/:id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Soft-delete your own question (or as admin)' })
  async deleteQuestion(
    @Param('id') questionId: string,
    @CurrentUser() user: { id: string; role: UserRole },
  ) {
    return this.questionsService.deleteQuestion(questionId, user.id, user.role);
  }

  @Post('questions/:id/answers')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Answer a question' })
  async createAnswer(
    @Param('id') questionId: string,
    @CurrentUser() user: { id: string; role: UserRole },
    @Body() dto: CreateAnswerDto,
  ) {
    return this.questionsService.createAnswer(
      questionId,
      user.id,
      user.role,
      dto,
    );
  }

  @Get('questions/:id/answers')
  @ApiOperation({ summary: 'Get a question thread with its answers' })
  async getQuestionThread(@Param('id') questionId: string) {
    return this.questionsService.getQuestionThread(questionId);
  }

  @Patch('answers/:id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Edit your own answer' })
  async updateAnswer(
    @Param('id') answerId: string,
    @CurrentUser() user: { id: string; role: UserRole },
    @Body() dto: UpdateAnswerDto,
  ) {
    return this.questionsService.updateAnswer(answerId, user.id, dto);
  }

  @Delete('answers/:id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Soft-delete your own answer (or as admin)' })
  async deleteAnswer(
    @Param('id') answerId: string,
    @CurrentUser() user: { id: string; role: UserRole },
  ) {
    return this.questionsService.deleteAnswer(answerId, user.id, user.role);
  }

  @Patch('answers/:id/best')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Mark an answer as the best answer (question author, lesson instructor or admin)',
  })
  async markBestAnswer(
    @Param('id') answerId: string,
    @CurrentUser() user: { id: string; role: UserRole },
  ) {
    return this.questionsService.markBestAnswer(answerId, user.id, user.role);
  }
}
