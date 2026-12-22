import Router from '../router'
import { useRippleUpdate } from '../utils/use-ripple-update'
import Updating from './updating'

/**
 * The update gate lives here rather than in a route, because an update reaches every page and the
 * pages most likely to be open are `/watch` and the download page, not the library.
 */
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
