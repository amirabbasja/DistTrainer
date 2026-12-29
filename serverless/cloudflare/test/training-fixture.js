export const managerStatus = {
  running: true,
  experiments: [{
    number: '7', experiment: '/project/experiments/7', status: 'running', pids: [1234],
    started_at: '2026-12-26T10:00:00+00:00', source_config: '/project/conf.json',
    config: '/project/experiments/7/experiment_config.json', log: '/project/experiments/7/experiment.log',
    completed_trials: 1, total_trials: 2,
    trials: [
      { name: '1', completed: true, episode: 10, timesteps: 1000, target_timesteps: 1000, average_reward: 0.0000123, success_rate_percent: 75.5 },
      { name: '2', completed: false, episode: null, timesteps: null, target_timesteps: 2000, average_reward: null, success_rate_percent: null },
    ],
  }, {
    number: '6', experiment: '/project/experiments/6', status: 'exited', pids: [], started_at: null,
    source_config: null, config: '/project/experiments/6/experiment_config.json', log: null,
    completed_trials: 0, total_trials: 1,
    trials: [{ name: '<script>trial</script>', completed: false, episode: 0, timesteps: 0, target_timesteps: null, average_reward: 0, success_rate_percent: 0 }],
  }],
  processes: [{ pid: 1234, command: ['python3', 'run_experiments.py', '--output-dir', '/project/experiments/7'] }],
  warnings: ['Could not read saved progress: <trial>.json'],
};
