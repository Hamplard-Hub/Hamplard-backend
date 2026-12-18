import { Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { QuestionsService } from '../lessons/questions.service';
import { CreateQuestionDto } from './dto/create-question.dto';
import { CreateAnswerDto } from './dto/create-answer.dto';
import { UpdateQuestionDto } from '../lessons/dto/update-question.dto';
import { UpdateAnswerDto } from '../lessons/dto/update-answer.dto';

/**
 * @deprecated Lesson Q&A is implemented by QuestionsService. This service only
 * delegates so the legacy /discussions routes share a single implementation,
 * validation and permission rules.
 */
@Injectable()
export class DiscussionsService {
  constructor(private readonly questionsService: QuestionsService) {}

  /** @deprecated Use QuestionsService.createQuestion. */
  createQuestion(
    lessonId: string,
    userId: string,
    role: UserRole | undefined,
    dto: CreateQuestionDto,
  ) {
    return this.questionsService.createQuestion(lessonId, userId, role, dto);
  }

  /** @deprecated Use QuestionsService.getQuestionsByLesson. */
  listThreads(lessonId: string, page = 1, limit = 20) {
    return this.questionsService.getQuestionsByLesson(lessonId, page, limit);
  }

  /** @deprecated Use QuestionsService.getQuestionThread. */
  getThread(questionId: string) {
    return this.questionsService.getQuestionThread(questionId);
  }

  /** @deprecated Use QuestionsService.updateQuestion. */
  updateQuestion(questionId: string, userId: string, dto: UpdateQuestionDto) {
    return this.questionsService.updateQuestion(questionId, userId, dto);
  }

  /** @deprecated Use QuestionsService.deleteQuestion. */
  deleteQuestion(questionId: string, userId: string, role?: UserRole) {
    return this.questionsService.deleteQuestion(questionId, userId, role);
  }

  /** @deprecated Use QuestionsService.createAnswer. */
  createAnswer(
    questionId: string,
    userId: string,
    role: UserRole | undefined,
    dto: CreateAnswerDto,
  ) {
    return this.questionsService.createAnswer(questionId, userId, role, dto);
  }

  /** @deprecated Use QuestionsService.updateAnswer. */
  updateAnswer(answerId: string, userId: string, dto: UpdateAnswerDto) {
    return this.questionsService.updateAnswer(answerId, userId, dto);
  }

  /** @deprecated Use QuestionsService.deleteAnswer. */
  deleteAnswer(answerId: string, userId: string, role?: UserRole) {
    return this.questionsService.deleteAnswer(answerId, userId, role);
  }

  /** @deprecated Use QuestionsService.markBestAnswer. */
  markBestAnswer(answerId: string, userId: string, role: UserRole | undefined) {
    return this.questionsService.markBestAnswer(answerId, userId, role);
  }
}
