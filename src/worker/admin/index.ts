// Everything under /api/admin requires the admin role.

import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { requireAdmin } from '../auth';
import accounts from './accounts';
import data from './data';
import mail from './mail';
import people from './people';
import stats from './stats';
import testPeople from './testpeople';
import upload from './upload';
import windows from './windows';

const admin = new Hono<AppEnv>();
admin.use('*', requireAdmin);
for (const r of [stats, windows, people, upload, mail, data, accounts, testPeople]) admin.route('/', r);

export default admin;
