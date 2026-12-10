use contracts_library/vesting/linear

pub fn vested_principal(
  principal: Int,
  start: Int,
  end: Int,
  timestamp: Int,
) -> Int {
  expect principal > 0 && start < end
  linear.vested_quantity(principal, start, end, timestamp)
}

test vesting_clamps_and_rounds_down() {
  and {
    vested_principal(11, 10, 20, 10) == 0,
    vested_principal(11, 10, 20, 15) == 5,
    vested_principal(11, 10, 20, 20) == 11,
  }
}
