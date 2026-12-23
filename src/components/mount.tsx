import Router from '../router'
import { useRippleUpdate } from '../utils/use-ripple-update'
import Updating from './updating'

const Mount = () => {
  const updating = useRippleUpdate()
  return (
    <>
      <Router/>
      {updating && <Updating/>}
    </>
  )
}

export default Mount
