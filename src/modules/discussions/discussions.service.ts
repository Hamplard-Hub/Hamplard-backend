import { Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { QuestionsService } from '../lessons/questions.service';
import { CreateQuestionDto } from './dto/create-question.dto';
import { CreateAnswerDto } from './dto/create-answer.dto';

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

  /** @deprecated Use QuestionsService.listQuestions. */
  listThreads(lessonId: string, page = 1, limit = 20) {
    return this.questionsService.listQuestions(lessonId, page, limit);
  }

  /** @deprecated Use QuestionsService.getQuestion. */
  getThread(questionId: string, page = 1, limit = 20) {
    return this.questionsService.getQuestion(questionId, page, limit);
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

  /** @deprecated Use QuestionsService.markBestAnswer. */
  markBestAnswer(answerId: string, userId: string, role: UserRole | undefined) {
    return this.questionsService.markBestAnswer(answerId, userId, role);
  }
}
