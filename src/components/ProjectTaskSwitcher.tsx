import { useEffect, useState } from 'react';
import { ChevronLeft } from 'lucide-react';
import type { ProjectTaskRunState } from '../../shared/project-task';
import { api } from '../api';
import { runQuickAction } from '../quickActions';
import { CompactButton } from './CompactButton';
import { EnumSelect } from './EnumSelect';

type TaskWorkspace = { id: string; title: string; sessionId: string; status: ProjectTaskRunState };

const statusLabels = { queued: '排队中', running: '执行中', review: '待验收', failed: '未完成', accepted: '已验收' } as const;

export function ProjectTaskSwitcher({ projectId, taskId, onSelect, onBack }: {
  projectId: string;
  taskId: string;
  onSelect: (sessionId: string, taskId: string) => void;
  onBack: () => void;
}) {
  const [tasks, setTasks] = useState<TaskWorkspace[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const response = await api.get(`/api/projects/${encodeURIComponent(projectId)}/task-workspaces`, { signal: controller.signal });
        if (response.ok) {
          const result = await response.json() as { tasks: TaskWorkspace[] };
          if (!controller.signal.aborted) setTasks(result.tasks);
        }
      } catch { /* Keep the current list during a transient disconnect. */ }
      finally { pending = false; }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [projectId]);

  const current = tasks.find(task => task.id === taskId);
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1" data-project-task-switcher>
    <CompactButton variant="text" onClick={onBack}><ChevronLeft size={14} aria-hidden="true" />项目任务</CompactButton>
    <CompactButton variant="text" onClick={() => runQuickAction('task-board')}>任务看板</CompactButton>
    {current && <div className="min-w-0 max-w-full">
      <EnumSelect label="切换项目任务" size="compact" value={taskId} options={tasks.map(task => ({ value: task.id, label: task.title }))}
        onChange={id => {
          const selected = tasks.find(task => task.id === id);
          if (selected) onSelect(selected.sessionId, selected.id);
        }} />
    </div>}
    {current && <span className="text-caption text-[var(--td-text-color-secondary)]">{statusLabels[current.status]}</span>}
  </div>;
}
