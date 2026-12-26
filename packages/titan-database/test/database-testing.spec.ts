/**
 * Database Testing Module Tests
 *
 * Comprehensive tests for the DatabaseTestingModule with Docker containers
 * for PostgreSQL, MySQL, and SQLite
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { isDockerAvailable } from '@omnitron-dev/testing/titan';

const skipIntegrationTests =
  process.env.SKIP_DOCKER_TESTS === 'true' || process.env.SKIP_DATABASE_TESTS === 'true' || !isDockerAvailable();

if (skipIntegrationTests && process.env['TEST_REQUIRE_DATABASE_DOCKER'] === 'true') {
  throw new Error('Database integration tests require Docker and cannot be skipped');
}
if (skipIntegrationTests) {
  console.log('⏭️ Skipping database-testing.spec.ts - requires Docker/PostgreSQL');
}

const describeOrSkip = skipIntegrationTests ? describe.skip : describe;

import { Application } from '@omnitron-dev/titan/application';
import { Module, Injectable } from '@omnitron-dev/titan/decorators';
import { sql } from 'kysely';
import { formatTimestampForDb, detectDialect } from '@kysera/core';
import {
  InjectDatabaseManager,
  InjectRepository,
  Repository,
  TransactionAwareRepository,
  DatabaseManager,
  TitanDatabaseModule,
} from '../src/index.js';
import { DatabaseTestingModule, DatabaseTestingService, DATABASE_TESTING_SERVICE } from '@omnitron-dev/testing/titan';
import { DatabaseTestManager } from '@omnitron-dev/testing/docker';
import type { DockerContainer } from '@omnitron-dev/testing/docker';

// Test entities
interface User {
  id: number;
  email: string;
  name: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface Post {
  id: number;
  user_id: number;
  title: string;
  content: string;
  published: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface Comment {
  id: number;
  post_id: number;
  user_id: number;
  content: string;
  createdAt: Date;
}

// Test repositories
@Repository<User>({
  table: 'users',
  timestamps: true,
})
class UserRepository extends TransactionAwareRepository<any, 'users', User, any, any> {
  private convertBooleansForSqlite(data: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      result[key] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    }
    return result;
  }

  private isMySQL(): boolean {
    try {
      const adapter = (this.executor as any).getExecutor().adapter;
      return adapter?.constructor?.name?.toLowerCase().includes('mysql') ?? false;
    } catch { return false; }
  }

  async create(data: Partial<User>): Promise<User> {
    const dialect = detectDialect(this.executor as any);
    const now = formatTimestampForDb(new Date(), dialect);
    const values = this.convertBooleansForSqlite({
      ...data,
      createdAt: now,
      updatedAt: now,
    });

    if (this.isMySQL()) {
      // MySQL: no RETURNING clause
      const insertResult = await this.executor
        .insertInto(this.tableName)
        .values(values as any)
        .executeTakeFirstOrThrow();
      const insertId = (insertResult as any).insertId;
      const user = await this.findById(Number(insertId));
      if (!user) throw new Error('Failed to retrieve inserted user');
      return user;
    }

    const result = await this.executor
      .insertInto(this.tableName)
      .values(values as any)
      .returningAll()
      .executeTakeFirstOrThrow();
    return result as unknown as User;
  }

  async findByEmail(email: string): Promise<User | undefined> {
    const result = await this.executor
      .selectFrom(this.tableName)
      .selectAll()
      .where('email' as any, '=', email)
      .executeTakeFirst();
    return result as User | undefined;
  }

  async findById(id: number): Promise<User | undefined> {
    const result = await this.executor
      .selectFrom(this.tableName)
      .selectAll()
      .where('id' as any, '=', id)
      .executeTakeFirst();
    return result as User | undefined;
  }

  async findAll(): Promise<User[]> {
    const result = await this.executor.selectFrom(this.tableName).selectAll().execute();
    return result as unknown as User[];
  }

  async update(id: number, data: Partial<User>): Promise<User> {
    const dialect = detectDialect(this.executor as any);
    const now = formatTimestampForDb(new Date(), dialect);
    const values = this.convertBooleansForSqlite({
      ...data,
      updatedAt: now,
    });

    if (this.isMySQL()) {
      await this.executor
        .updateTable(this.tableName)
        .set(values as any)
        .where('id' as any, '=', id)
        .execute();
      const updated = await this.findById(id);
      if (!updated) throw new Error(`User ${id} not found`);
      return updated;
    }

    const result = await this.executor
      .updateTable(this.tableName)
      .set(values as any)
      .where('id' as any, '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return result as unknown as User;
  }
}

@Repository<Post>({
  table: 'posts',
  timestamps: true,
})
class PostRepository extends TransactionAwareRepository<any, 'posts', Post, any, any> {
  private convertBooleansForSqlite(data: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
      result[key] = typeof value === 'boolean' ? (value ? 1 : 0) : value;
    }
    return result;
  }

  private isMySQL(): boolean {
    try {
      const adapter = (this.executor as any).getExecutor().adapter;
      return adapter?.constructor?.name?.toLowerCase().includes('mysql') ?? false;
    } catch { return false; }
  }

  async create(data: Partial<Post>): Promise<Post> {
    const dialect = detectDialect(this.executor as any);
    const now = formatTimestampForDb(new Date(), dialect);
    const values = this.convertBooleansForSqlite({
      ...data,
      createdAt: now,
      updatedAt: now,
    });

    if (this.isMySQL()) {
      const insertResult = await this.executor
        .insertInto(this.tableName)
        .values(values as any)
        .executeTakeFirstOrThrow();
      const insertId = (insertResult as any).insertId;
      const result = await this.executor
        .selectFrom(this.tableName).selectAll()
        .where('id' as any, '=', Number(insertId))
        .executeTakeFirst();
      return result as unknown as Post;
    }

    const result = await this.executor
      .insertInto(this.tableName)
      .values(values as any)
      .returningAll()
      .executeTakeFirstOrThrow();
    return result as unknown as Post;
  }

  async findByUserId(userId: number): Promise<Post[]> {
    const result = await this.executor
      .selectFrom(this.tableName)
      .selectAll()
      .where('user_id' as any, '=', userId)
      .execute();
    return result as unknown as Post[];
  }
}

@Repository<Comment>({
  table: 'comments',
})
class CommentRepository extends TransactionAwareRepository<any, 'comments', Comment, any, any> {
  private isMySQL(): boolean {
    try {
      const adapter = (this.executor as any).getExecutor().adapter;
      return adapter?.constructor?.name?.toLowerCase().includes('mysql') ?? false;
    } catch { return false; }
  }

  async create(data: Partial<Comment>): Promise<Comment> {
    const dialect = detectDialect(this.executor as any);
    const now = formatTimestampForDb(new Date(), dialect);
    const values = { ...data, createdAt: now } as any;

    if (this.isMySQL()) {
      const insertResult = await this.executor
        .insertInto(this.tableName)
        .values(values)
        .executeTakeFirstOrThrow();
      const insertId = (insertResult as any).insertId;
      const result = await this.executor
        .selectFrom(this.tableName).selectAll()
        .where('id' as any, '=', Number(insertId))
        .executeTakeFirst();
      return result as unknown as Comment;
    }

    const result = await this.executor
      .insertInto(this.tableName)
      .values(values)
      .returningAll()
      .executeTakeFirstOrThrow();
    return result as unknown as Comment;
  }
}

// Test service
@Injectable()
class BlogService {
  constructor(
    @InjectRepository(UserRepository) private userRepo: UserRepository,
    @InjectRepository(PostRepository) private postRepo: PostRepository,
    @InjectRepository(CommentRepository) private commentRepo: CommentRepository,
    @InjectDatabaseManager() private dbManager: DatabaseManager
  ) {}

  async createUserWithPost(userData: Partial<User>, postData: Partial<Post>): Promise<{ user: User; post: Post }> {
    const user = await this.userRepo.create(userData);
    const post = await this.postRepo.create({
      ...postData,
      user_id: user.id,
    });
    return { user, post };
  }

  async getUserStats(userId: number): Promise<any> {
    const db = await this.dbManager.getConnection();
    const result = await db
      .selectFrom('users')
      .leftJoin('posts', 'users.id', 'posts.user_id')
      .leftJoin('comments', 'users.id', 'comments.user_id')
      .where('users.id', '=', userId)
      .select([
        'users.id',
        'users.name',
        sql<number>`COUNT(DISTINCT posts.id)`.as('post_count'),
        sql<number>`COUNT(DISTINCT comments.id)`.as('comment_count'),
      ])
      .groupBy(['users.id', 'users.name'])
      .executeTakeFirst();
    return result;
  }
}

describe.skipIf(process.env['SKIP_DATABASE_TESTS'] === 'true')('DatabaseTestingModule', () => {
  let app: Application;
  let testService: DatabaseTestingService;
  let _blogService: BlogService;
  let userRepo: UserRepository;

  describe('SQLite In-Memory Testing', () => {
    beforeEach(async () => {
      @Module({
        imports: [
          DatabaseTestingModule.forTest({
            transactional: true,
            autoMigrate: false, // Disable migrations for manual schema creation
            autoClean: true,
          }),
          TitanDatabaseModule.forFeature([UserRepository, PostRepository, CommentRepository]),
        ],
        providers: [BlogService],
      })
      class LocalTestModule {}

      app = await Application.create({
        imports: [LocalTestModule],
        logging: { level: 'silent' },
        disableGracefulShutdown: true,
      });

      testService = (await app.resolveAsync(DATABASE_TESTING_SERVICE)) as DatabaseTestingService;
      _blogService = (await app.resolveAsync(BlogService)) as BlogService;
      userRepo = (await app.resolveAsync(UserRepository)) as UserRepository;

      // Initialize test database
      await testService.initialize();

      // Create tables
      const db = await testService.getTestConnection();
      const { rows } = await sql<{ name: string; file: string }>`PRAGMA database_list`.execute(db);
      expect(rows.find(row => row.name === 'main')?.file).toBe('');
      await sql`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          active BOOLEAN DEFAULT TRUE,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `.execute(db);

      await sql`
        CREATE TABLE posts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          content TEXT,
          published BOOLEAN DEFAULT FALSE,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id)
        )
      `.execute(db);

      await sql`
        CREATE TABLE comments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          post_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          content TEXT NOT NULL,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (post_id) REFERENCES posts(id),
          FOREIGN KEY (user_id) REFERENCES users(id)
        )
      `.execute(db);

      // Run beforeEach hook
      await testService.beforeEach();
    });

    afterEach(async () => {
      await testService.afterEach();
      await testService.afterAll();
      await app.stop();
    });

    it('should automatically rollback transactions', async () => {
      // Create test data
      const user = await userRepo.create({
        email: 'test@example.com',
        name: 'Test User',
        active: true,
      });

      expect(user.id).toBeDefined();
      expect(user.email).toBe('test@example.com');

      // Verify data exists in transaction
      const found = await userRepo.findByEmail('test@example.com');
      expect(found).toBeDefined();
      expect(found?.id).toBe(user.id);
    });

    it('should clean database between tests', async () => {
      // This test should not see data from previous test
      const users = await userRepo.findAll();
      expect(users).toHaveLength(0);
    });

    it('should seed database with test data', async () => {
      // Seed test data
      await testService.seedDatabase([
        {
          table: 'users',
          data: [
            { email: 'user1@example.com', name: 'User 1', active: true },
            { email: 'user2@example.com', name: 'User 2', active: false },
          ],
        },
        {
          table: 'posts',
          data: { user_id: 1, title: 'First Post', content: 'Content' },
        },
      ]);

      const users = await userRepo.findAll();
      expect(users).toHaveLength(2);

      const hasUser1 = await testService.assertDatabaseHas('users', {
        email: 'user1@example.com',
      });
      expect(hasUser1).toBe(true);
    });

    it('should support factory pattern for test data', async () => {
      let counter = 0;
      const users = await testService.factory<User>(
        'users',
        () => ({
          email: `user${++counter}@example.com`,
          name: `User ${counter}`,
          active: counter % 2 === 0,
        }),
        5
      );

      expect(users).toHaveLength(5);
      expect(users[0].email).toBe('user1@example.com');
      expect(users[4].email).toBe('user5@example.com');

      const count = await testService.assertDatabaseCount('users', 5);
      expect(count).toBe(true);
    });

    it('should throw when creating savepoints outside transactional context', async () => {
      // Savepoints require the test to be running inside an active transaction.
      // DatabaseTestingService.createSavepoint validates this and throws if not.
      await expect(
        testService.createSavepoint('test_savepoint')
      ).rejects.toThrow(/[Ss]avepoint|transactional/);
    });

    it('should provide database assertions', async () => {
      const _user = await userRepo.create({
        email: 'assert@example.com',
        name: 'Assert User',
      });

      // Assert database has record
      const hasRecord = await testService.assertDatabaseHas('users', {
        email: 'assert@example.com',
        name: 'Assert User',
      });
      expect(hasRecord).toBe(true);

      // Assert database missing record
      const missingRecord = await testService.assertDatabaseMissing('users', {
        email: 'nonexistent@example.com',
      });
      expect(missingRecord).toBe(true);

      // Assert database count
      const hasOneUser = await testService.assertDatabaseCount('users', 1);
      expect(hasOneUser).toBe(true);
    });
  });

  describeOrSkip('PostgreSQL Integration', () => {
    let pgContainer: DockerContainer;
    let pgApp: Application;
    let pgTestService: DatabaseTestingService;

    beforeAll(async () => {
      // Start PostgreSQL container
      pgContainer = await DatabaseTestManager.createPostgresContainer({
        database: 'testdb',
        user: 'testuser',
        password: 'testpass',
      });

      const port = pgContainer.ports.get(5432)!;

      // Create module with PostgreSQL connection
      @Module({
        imports: [
          DatabaseTestingModule.forTest({
            connection: {
              dialect: 'postgres',
              connection: {
                host: 'localhost',
                port,
                database: 'testdb',
                user: 'testuser',
                password: 'testpass',
              },
            },
            transactional: true,
            autoMigrate: false,
            autoClean: true,
            isolatedSchema: true,
          }),
          TitanDatabaseModule.forFeature([UserRepository, PostRepository, CommentRepository]),
        ],
        providers: [BlogService],
        exports: [BlogService],
      })
      class PgTestModule {}

      pgApp = await Application.create(PgTestModule, {
        logging: { level: 'silent' },
        disableGracefulShutdown: true,
      });

      pgTestService = (await pgApp.resolveAsync(DatabaseTestingService)) as DatabaseTestingService;
      await pgTestService.initialize();

      // Create tables in isolated schema
      const db = await pgTestService.getTestConnection();
      await sql`
        CREATE TABLE users (
          id SERIAL PRIMARY KEY,
          email VARCHAR(255) NOT NULL UNIQUE,
          name VARCHAR(255) NOT NULL,
          active BOOLEAN DEFAULT TRUE,
          "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `.execute(db);

      await sql`
        CREATE TABLE posts (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id),
          title VARCHAR(255) NOT NULL,
          content TEXT,
          published BOOLEAN DEFAULT FALSE,
          "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `.execute(db);

      await sql`
        CREATE TABLE comments (
          id SERIAL PRIMARY KEY,
          post_id INTEGER NOT NULL REFERENCES posts(id),
          user_id INTEGER NOT NULL REFERENCES users(id),
          content TEXT NOT NULL,
          "createdAt" TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `.execute(db);
    });
    // 90 s against the Postgres factory's own 45 s — the same relationship, and
    // it was already the reason this one did not fail.

    afterAll(async () => {
    // Optional-chained on purpose. When the container hook times out — a
    // 60-second budget against `docker run` on a busy host — none of these
    // exist, and an unguarded teardown then throws
    // "Cannot read properties of undefined", turning one failure into two and
    // putting its own error where the real cause used to be. It also leaves the
    // container behind, because `cleanup()` is never reached.
      await pgTestService?.afterAll();
      await pgApp?.stop();
      await pgContainer?.cleanup();
    });

    beforeEach(async () => {
      await pgTestService.beforeEach();
    });

    afterEach(async () => {
      await pgTestService.afterEach();
    });

    it('should work with PostgreSQL database', async () => {
      const blogService = (await pgApp.resolveAsync(BlogService)) as BlogService;
      const _userRepo = (await pgApp.resolveAsync(UserRepository)) as UserRepository;

      const { user, post } = await blogService.createUserWithPost(
        { email: 'pg@example.com', name: 'PG User' },
        { title: 'PostgreSQL Post', content: 'Content' }
      );

      expect(user.id).toBeDefined();
      expect(post.user_id).toBe(user.id);

      const stats = await blogService.getUserStats(user.id);
      expect(stats).toBeDefined();
      expect(stats!.id).toBe(user.id);
      expect(stats!.name).toBe('PG User');
      // PostgreSQL COUNT() returns bigint strings via pg driver
      expect(Number(stats!.post_count)).toBe(1);
      expect(Number(stats!.comment_count)).toBe(0);
    });

    it('should support PostgreSQL-specific features', async () => {
      const db = await pgTestService.getTestConnection();

      // Use PostgreSQL JSON functions
      await sql`
        INSERT INTO users (email, name, active)
        VALUES ('json@example.com', 'JSON User', true)
      `.execute(db);

      // Use RETURNING clause
      const result = await sql`
        UPDATE users
        SET name = 'Updated JSON User'
        WHERE email = 'json@example.com'
        RETURNING id, name
      `.execute(db);

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toEqual(
        expect.objectContaining({
          name: 'Updated JSON User',
        })
      );
    });

    it('should isolate schemas between test suites', async () => {
      const db = await pgTestService.getTestConnection();

      // Check that we're in an isolated schema
      const schemaResult = await sql`SELECT current_schema()`.execute(db);
      const currentSchema = (schemaResult.rows[0] as any).current_schema;
      expect(currentSchema).toMatch(/^test_/);
      expect(currentSchema).not.toBe('public');
    });
  });

  describeOrSkip('MySQL Integration', () => {
    let mysqlContainer: Awaited<ReturnType<typeof DatabaseTestManager.createMySQLContainer>>;
    let mysqlApp: Application;
    let mysqlTestService: DatabaseTestingService;

    beforeAll(async () => {
      // Start MySQL container
      mysqlContainer = await DatabaseTestManager.createMySQLContainer({
        database: 'testdb',
        user: 'testuser',
        password: 'testpass',
        rootPassword: 'rootpass',
      });

      const port = mysqlContainer.ports.get(3306)!;

      // Create module with MySQL connection
      @Module({
        imports: [
          DatabaseTestingModule.forTest({
            connection: {
              dialect: 'mysql',
              connection: {
                host: mysqlContainer.host,
                serverPublicKey: mysqlContainer.serverPublicKey,
                port,
                database: 'testdb',
                user: 'testuser',
                password: 'testpass',
              },
            },
            transactional: true,
            autoMigrate: false,
            autoClean: true,
          }),
          TitanDatabaseModule.forFeature([UserRepository, PostRepository, CommentRepository]),
        ],
        providers: [BlogService],
        exports: [BlogService],
      })
      class MySQLTestModule {}

      mysqlApp = await Application.create(MySQLTestModule, {
        logging: { level: 'silent' },
        disableGracefulShutdown: true,
      });

      mysqlTestService = (await mysqlApp.resolveAsync(DatabaseTestingService)) as DatabaseTestingService;
      await mysqlTestService.initialize();

      // Create tables
      const db = await mysqlTestService.getTestConnection();
      await sql`
        CREATE TABLE users (
          id INT AUTO_INCREMENT PRIMARY KEY,
          email VARCHAR(255) NOT NULL UNIQUE,
          name VARCHAR(255) NOT NULL,
          active BOOLEAN DEFAULT TRUE,
          createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )
      `.execute(db);

      await sql`
        CREATE TABLE posts (
          id INT AUTO_INCREMENT PRIMARY KEY,
          user_id INT NOT NULL,
          title VARCHAR(255) NOT NULL,
          content TEXT,
          published BOOLEAN DEFAULT FALSE,
          createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id)
        )
      `.execute(db);

      await sql`
        CREATE TABLE comments (
          id INT AUTO_INCREMENT PRIMARY KEY,
          post_id INT NOT NULL,
          user_id INT NOT NULL,
          content TEXT NOT NULL,
          createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (post_id) REFERENCES posts(id),
          FOREIGN KEY (user_id) REFERENCES users(id)
        )
      `.execute(db);
    });
    // 120 s, because the factory this hook calls is allowed 90 s on its own:
    // `createMySQLContainer` passes `waitFor.timeout: 90000` with the comment
    // "MySQL 8.0 can take longer to initialize". A 60 s hook could therefore
    // expire while the call inside it was still waiting legitimately — the two
    // budgets contradicted each other, and the smaller one was on the outside.
    // Observed as `Hook timed out in 60000ms` on an otherwise healthy host.

    afterAll(async () => {
    // Optional-chained on purpose. When the container hook times out — a
    // 60-second budget against `docker run` on a busy host — none of these
    // exist, and an unguarded teardown then throws
    // "Cannot read properties of undefined", turning one failure into two and
    // putting its own error where the real cause used to be. It also leaves the
    // container behind, because `cleanup()` is never reached.
      await mysqlTestService?.afterAll();
      await mysqlApp?.stop();
      await mysqlContainer?.cleanup();
    });

    beforeEach(async () => {
      await mysqlTestService.beforeEach();
    });

    afterEach(async () => {
      await mysqlTestService.afterEach();
    });

    it('should work with MySQL database', async () => {
      const blogService = (await mysqlApp.resolveAsync(BlogService)) as BlogService;
      const _userRepo = (await mysqlApp.resolveAsync(UserRepository)) as UserRepository;

      const { user, post } = await blogService.createUserWithPost(
        { email: 'mysql@example.com', name: 'MySQL User' },
        { title: 'MySQL Post', content: 'Content' }
      );

      expect(user.id).toBeDefined();
      expect(post.user_id).toBe(user.id);

      const stats = await blogService.getUserStats(user.id);
      expect(stats).toBeDefined();
      expect(stats!.id).toBe(user.id);
      expect(stats!.name).toBe('MySQL User');
      expect(Number(stats!.post_count)).toBe(1);
      expect(Number(stats!.comment_count)).toBe(0);
    });

    it('should support MySQL-specific features', async () => {
      const db = await mysqlTestService.getTestConnection();

      // Use MySQL-specific INSERT ... ON DUPLICATE KEY UPDATE
      await sql`
        INSERT INTO users (email, name, active)
        VALUES ('duplicate@example.com', 'Original Name', true)
        ON DUPLICATE KEY UPDATE name = 'Updated Name'
      `.execute(db);

      // Insert again to trigger update
      await sql`
        INSERT INTO users (email, name, active)
        VALUES ('duplicate@example.com', 'New Name', false)
        ON DUPLICATE KEY UPDATE name = 'Updated Name', active = false
      `.execute(db);

      const result = await sql`
        SELECT * FROM users WHERE email = 'duplicate@example.com'
      `.execute(db);

      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toEqual(
        expect.objectContaining({
          email: 'duplicate@example.com',
          name: 'Updated Name',
          active: 0, // MySQL returns 0/1 for boolean
        })
      );
    });

    it('should handle foreign key constraints properly', async () => {
      const db = await mysqlTestService.getTestConnection();

      // Verify foreign key checks are handled during cleanup
      await sql`
        INSERT INTO users (email, name) VALUES ('fk@example.com', 'FK User')
      `.execute(db);

      const userResult = await sql`
        SELECT id FROM users WHERE email = 'fk@example.com'
      `.execute(db);
      const userId = (userResult.rows[0] as any).id;

      await sql`
        INSERT INTO posts (user_id, title, content)
        VALUES (${userId}, 'FK Post', 'Content')
      `.execute(db);

      // Clean should handle foreign keys properly
      await mysqlTestService.cleanDatabase();

      const countResult = await sql`
        SELECT COUNT(*) as count FROM posts
      `.execute(db);
      expect((countResult.rows[0] as any).count).toBe(0);
    });
  });

  describe('Advanced Testing Features', () => {
    let app: Application;
    let testService: DatabaseTestingService;

    beforeEach(async () => {
      @Module({
        imports: [
          DatabaseTestingModule.forTest({
            transactional: true,
            autoMigrate: false,
            autoClean: true,
            autoSeed: false, // Seed manually to avoid closure issues
            preserveTables: ['migrations'], // Preserve migration table
          }),
          TitanDatabaseModule.forFeature([UserRepository, PostRepository, CommentRepository]),
        ],
        providers: [BlogService],
      })
      class AdvancedTestModule {}

      app = await Application.create({
        imports: [AdvancedTestModule],
        disableDefaultProviders: true,
      });

      testService = (await app.resolveAsync(DATABASE_TESTING_SERVICE)) as DatabaseTestingService;
      await testService.initialize();

      // Create tables
      const db = await testService.getTestConnection();
      await sql`
        CREATE TABLE migrations (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          executed_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `.execute(db);

      await sql`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          active BOOLEAN DEFAULT TRUE,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `.execute(db);

      await sql`
        CREATE TABLE posts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          title TEXT NOT NULL,
          content TEXT,
          published BOOLEAN DEFAULT FALSE,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (user_id) REFERENCES users(id)
        )
      `.execute(db);

      await sql`
        CREATE TABLE comments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          post_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          content TEXT NOT NULL,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (post_id) REFERENCES posts(id),
          FOREIGN KEY (user_id) REFERENCES users(id)
        )
      `.execute(db);

      // Add migration record (this table should be preserved by autoClean)
      await sql`
        INSERT INTO migrations (id, name) VALUES (1, 'initial_migration')
      `.execute(db);

      await testService.beforeEach();

      // Seed test data manually AFTER beforeEach (autoClean clears data)
      await sql`
        INSERT INTO users (email, name, active)
        VALUES ('admin@example.com', 'Admin', 1)
      `.execute(db);
      for (let i = 1; i <= 3; i++) {
        await sql`
          INSERT INTO users (email, name, active)
          VALUES (${`user${i}@example.com`}, ${`User ${i}`}, ${i % 2 === 1 ? 1 : 0})
        `.execute(db);
      }
    });

    afterEach(async () => {
      await testService.afterEach();
      await testService.afterAll();
      await app.stop();
    });

    it('should seed with custom function', async () => {
      const userRepo = (await app.resolveAsync(UserRepository)) as UserRepository;

      const users = await userRepo.findAll();
      expect(users).toHaveLength(4); // 1 admin + 3 regular users

      const admin = await userRepo.findByEmail('admin@example.com');
      expect(admin).toBeDefined();
      expect(admin?.name).toBe('Admin');
    });

    it('should preserve specified tables during cleanup', async () => {
      const db = await testService.getTestConnection();

      // Add data to users table
      await sql`
        INSERT INTO users (email, name) VALUES ('temp@example.com', 'Temp User')
      `.execute(db);

      // Clean database
      await testService.cleanDatabase();

      // Check migrations table was preserved
      const migrations = await sql`
        SELECT * FROM migrations
      `.execute(db);
      expect(migrations.rows).toHaveLength(1);

      // Check users table was cleaned
      const users = await sql`
        SELECT * FROM users
      `.execute(db);
      expect(users.rows).toHaveLength(0);
    });

    it('should execute queries in test context', async () => {
      const result = await testService.execute(async (db) => {
        // Insert data
        await db.insertInto('users').values({ email: 'execute@example.com', name: 'Execute User' }).execute();

        // Query data
        return db.selectFrom('users').where('email', '=', 'execute@example.com').selectAll().executeTakeFirst();
      });

      expect(result).toBeDefined();
      expect(result?.email).toBe('execute@example.com');
    });

    it('should support verbose mode for debugging', async () => {
      // This would show additional logging if verbose: true was set
      const db = await testService.getTestConnection();

      await sql`
        INSERT INTO users (email, name) VALUES ('verbose@example.com', 'Verbose User')
      `.execute(db);

      const exists = await testService.assertDatabaseHas('users', {
        email: 'verbose@example.com',
      });
      expect(exists).toBe(true);
    });
  });

  describe('Error Handling', () => {
    let app: Application;
    let testService: DatabaseTestingService;

    beforeEach(async () => {
      // Create a fresh module for each test to get a clean database
      @Module({
        imports: [
          DatabaseTestingModule.forTest({
            transactional: true,
            autoMigrate: false,
            autoClean: true,
          }),
          TitanDatabaseModule.forFeature([UserRepository, PostRepository, CommentRepository]),
        ],
        providers: [BlogService],
      })
      class ErrorHandlingTestModule {}

      app = await Application.create({
        imports: [ErrorHandlingTestModule],
        logging: { level: 'silent' },
        disableGracefulShutdown: true,
      });

      testService = (await app.resolveAsync(DATABASE_TESTING_SERVICE)) as DatabaseTestingService;
      await testService.initialize();

      const db = await testService.getTestConnection();
      await sql`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          active BOOLEAN DEFAULT TRUE,
          createdAt DATETIME DEFAULT CURRENT_TIMESTAMP,
          updatedAt DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `.execute(db);

      await testService.beforeEach();
    });

    afterEach(async () => {
      await testService.afterEach();
      await testService.afterAll();
      await app.stop();
    });

    it('should handle savepoint errors gracefully', async () => {
      // Try to rollback without creating savepoint first
      await expect(testService.rollbackToSavepoint('nonexistent')).rejects.toThrow(
        'Savepoints require transactional mode'
      );
    });

    it('should handle seed errors gracefully', async () => {
      // Try to seed non-existent table
      await expect(
        testService.seedDatabase([
          {
            table: 'nonexistent_table',
            data: { id: 1, name: 'Test' },
          },
        ])
      ).resolves.not.toThrow(); // Should not throw, just log warning in verbose mode
    });

    it('should handle cleanup errors gracefully', async () => {
      const db = await testService.getTestConnection();

      // Create a table with foreign key that can't be cleaned easily
      await sql`
        CREATE TABLE locked_table (
          id INTEGER PRIMARY KEY,
          data TEXT
        )
      `.execute(db);

      // This should not throw even if cleanup has issues
      await expect(testService.cleanDatabase()).resolves.not.toThrow();
    });
  });
});
