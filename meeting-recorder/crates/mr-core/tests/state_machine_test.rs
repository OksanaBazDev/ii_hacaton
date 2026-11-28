use mr_core::MeetingState;

#[test]
fn state_machine_transitions() {
  assert!(MeetingState::Idle.can_start());
  assert!(MeetingState::Ready.can_start());
  assert!(!MeetingState::Recording.can_start());
}
