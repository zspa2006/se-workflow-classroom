// 报名管理 · 模块入口
// 组装报名服务、名单与接口；加载时写入固定种子记录（ACT-1002 因此启动即满员）。
import {createRegistrationService} from './registration-service.mjs';
import {createRoster} from './roster.mjs';
import {createRegistrationApi} from './routes.mjs';
import {seedRegistrations} from '../../data/seed-registrations.mjs';

export function createRegistrationModule({quota, activities}) {
  const service = createRegistrationService({quota});
  const roster = createRoster({activities, registrations: service});
  for (const seed of seedRegistrations) {
    service.register(seed);
  }
  return {
    service,
    roster,
    handleApi: createRegistrationApi({activities, service, roster}),
    seedCount: seedRegistrations.length,
  };
}
